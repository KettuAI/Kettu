// What every built-in agent shares: the types, the launch and detection helpers, and the list of
// one module per agent in agents/.

import { stat } from 'node:fs/promises'
import path from 'node:path'
import type {
  AgentProtocol,
  AgentStatus,
  HarnessReason,
  InstalledCli,
  LimitsReason,
  ModelApiReason,
  UnusedProgramReason,
} from '@shared/agent-host'
import type { NodeRuntime } from '@shared/host-control'
import type { Platform } from '@shared/platform'
import type { HostSettings } from '@shared/settings'
import { harnessOf, type AgentId, type HarnessId } from '@shared/thread'
import { listInstalled, type InstalledAdapter } from './adapter-install'
import { AMP } from './agents/amp'
import { ANTIGRAVITY } from './agents/antigravity'
import { AUGGIE } from './agents/auggie'
import { AUTOHAND } from './agents/autohand'
import { BOB } from './agents/bob'
import { CLAUDE_CODE } from './agents/claude-code'
import { CLINE } from './agents/cline'
import { CODEBUDDY } from './agents/codebuddy'
import { CODEWHALE } from './agents/codewhale'
import { CODEX } from './agents/codex'
import { COPILOT } from './agents/copilot'
import { CURSOR } from './agents/cursor'
import { CORTEX_CODE } from './agents/cortex-code'
import { CORUST_AGENT } from './agents/corust-agent'
import { CROW_CLI } from './agents/crow-cli'
import { DEEPAGENTS } from './agents/deepagents'
import { DEEPSEEK } from './agents/deepseek'
import { DEVIN } from './agents/devin'
import { DIMCODE } from './agents/dimcode'
import { DIRAC } from './agents/dirac'
import { DOUBAO } from './agents/doubao'
import { DROID } from './agents/droid'
import { fakeAgent } from './agents/fake-agent'
import { FAST_AGENT } from './agents/fast-agent'
import { GEMINI } from './agents/gemini'
import { GITLAB_DUO } from './agents/gitlab-duo'
import { GLM } from './agents/glm'
import { GOOSE } from './agents/goose'
import { GROK } from './agents/grok'
import { HERMES } from './agents/hermes'
import { DEVECO } from './agents/deveco'
import { KILO } from './agents/kilo'
import { KIMCHI } from './agents/kimchi'
import { KIMI } from './agents/kimi'
import { MINIMAX } from './agents/minimax'
import { MINION } from './agents/minion'
import { MUSE } from './agents/muse'
import { JUNIE } from './agents/junie'
import { KIRO } from './agents/kiro'
import { MISTRAL_VIBE } from './agents/mistral-vibe'
import { NOVA } from './agents/nova'
import { OMP } from './agents/omp'
import { OPENCODE } from './agents/opencode'
import { PI } from './agents/pi'
import { POOLSIDE } from './agents/poolside'
import { QODER } from './agents/qoder'
import { QODER_CN } from './agents/qoder-cn'
import { QWEN } from './agents/qwen'
import { SIGIT } from './agents/sigit'
import { STAKPAK } from './agents/stakpak'
import { TRAE } from './agents/trae'
import { VTCODE } from './agents/vtcode'
import { ZCODE } from './agents/zcode'
import { listArchiveInstalls, programPath, type InstalledArchive } from './archive-install'
import { npmShimUpdateCommand, type BinaryInstalls } from './binary-install'
import {
  commandOf,
  fileState,
  installedPackages,
  locateChosen,
  type InstalledPackage,
} from './chosen-program'
import type { AdapterLookup } from './codex-binary'
import type { AgentConnection } from './connection'
import { isDesktopAppBinary } from './desktop-app-binary'
import type { HostedContext } from './driver'
import type { OptionsFreshness } from './agent-manager/options-freshness'
import { findCommand, findCommands, needsShell, type Env, type ListFolder } from './find-command'
import { inNpmRange, usable, type HarnessRule } from './harness-manifest'
import { t, type HostKey } from './i18n'
import {
  CLI_FILES,
  checkCli,
  findInstalledCli,
  isNodeScriptFile,
  packageCli,
  resolveNodeScriptCli,
  SHIM_LIMIT,
  shimTarget,
  type AdapterCli,
  type CliFiles,
  type CliProbe,
  type FoundCli,
} from './installed-cli'
import { orderInstalls, type VersionChoice } from './harness-versions'
import { formatCommand, quotePowerShell } from './quote'
import { satisfiesNode, type ConfigFolder, type NodeProbe } from './shell-env'
import { readUvxVersion, uvxLaunchArgs } from './uvx-install'
import { compareVersions } from './versions'

/** The router's flag that starts each session's process in the session's folder. */
export const FOLDER_PER_SESSION = '--folder-per-session'
/** The router's flag naming the flag a session's process may start with when Kettu asks. */
const SESSION_FLAG = '--session-flag='
/** The router's flag naming a value flag (`--flag <value>`) a session's process may start with. */
const SESSION_ARG = '--session-arg='

function sessionFlagArgs(sessionFlag?: string): string[] {
  return sessionFlag ? [`${SESSION_FLAG}${sessionFlag}`] : []
}

export type LaunchKind =
  // Installed from npm into the data directory and run on the user's Node.js. With `perSession`,
  // through the session router, which gives each session an adapter process of its own. `args`
  // turns on its ACP mode, and `env` keeps its variables to its own launches. A `library` is
  // not run: its driver loads its entry module into the agent host. Its version comes from the
  // Registry or the bundled versions, never from here.
  | {
      kind: 'package'
      package: string
      perSession?: true
      /** Per-session CLI flag forwarded through the session router when the harness's help lists it. */
      sessionFlag?: string
      library?: true
      /**
       * Not in the Registry as Kettu installs it: the bundled version is the oldest that runs, and
       * npm's newer ones are offered as updates.
       */
      fromVendor?: true
      /** The oldest version the mapping accepts; the Registry's older ones are not used. */
      minimum?: string
      /** With `fromVendor`, the versions an update may move to, as an npm range. */
      updates?: string
      args?: string[]
      env?: Record<string, string>
      /**
       * The command the package installs for people to run in a terminal. The user's own install
       * of it runs in place of Kettu's, with `args`, when its version is within `updates` and from
       * `minimum`, and the compatibility manifest does not hold it back.
       */
      command?: string
      /** Where its vendor's own installer puts the command off Windows, from the home folder. */
      installedAt?: string[]
    }
  // With `perSession`, through the session router, which starts each session's process in the
  // session's own folder, for a program that runs everything in the folder it started in, and
  // with `sessionFlag` / `sessionArgs` added for a session Kettu asks for them, once the
  // program's help lists them.
  | {
      kind: 'binary'
      command: string
      args: string[]
      perSession?: true
      sessionFlag?: string
      sessionArgs?: readonly string[]
    }
  // Run as `uvx <package>==<version> <args>` (or `uvx --from <package>==<version> --with <req>
  // <package> <args>` when `with` pins extra dependencies), which installs the package on first use.
  | {
      kind: 'uvx'
      package: string
      args: string[]
      minimum?: string
      /** Extra PEP 508 dependency requirements passed to uvx as `--with <req>`. */
      with?: readonly string[]
    }
  // A script run with Electron's own Node.js, so it needs no Node.js on the machine.
  | { kind: 'node-script'; script: string }

/** How Kettu talks to an agent; each protocol has its driver in `drivers.ts`. */
export type { AgentProtocol }

/** Whether a harness's model catalog is cached agent-wide or per `(agent, folder)`. */
export type ModelCatalogScope = 'agent' | 'folder'

/**
 * An interface of the harness's own that an agent runs on in place of the definition's protocol
 * whenever it can. The definition's protocol runs instead for a version of the program outside
 * `checked` that the compatibility manifest does not let through, one it holds back, or after a
 * start over it failed. A session opens the same either way.
 */
export interface PreferredProtocol {
  protocol: AgentProtocol
  /**
   * The versions of the harness's program it takes by default, as an npm range: from the one it
   * was checked on to the next major version, which the harness checks watch.
   */
  checked: string
}

export interface AgentDefinition {
  id: HarnessId
  name: string
  registryId: string
  /** The plugin that added it, for one that is not Kettu's own. */
  plugin?: NonNullable<AgentStatus['plugin']>
  /** The account elsewhere an external Bot stands for; no list of agents shows one. */
  external?: {
    connect(context: HostedContext): AgentConnection
    /** It listens for what the assistant sends on its own, so it does not stop while idle. */
    keepRunning(): boolean
  }
  /** Variables its process gets and no command line shows, since they may hold secrets. */
  launchEnv?: Readonly<Record<string, string>>
  /** The protocol it speaks; ACP when not given. */
  protocol?: AgentProtocol
  /**
   * The environment that turns a folder's own config off for every session of its process, which
   * `acp-folders` runs it with until the user lets a folder's own settings apply; or what writes
   * the files it names into Kettu's folder `dir` for the agent, before each start.
   */
  folderConfigOff?:
    | Readonly<Record<string, string>>
    | ((dir: string, env: Env, platform: Platform) => Promise<Record<string, string>>)
  /**
   * Launch arguments that turn a folder's own config off with `folderConfigOff`, for the program's
   * versions from `since` on, which take them; an older version starts without them.
   */
  folderConfigOffArgs?: { args: readonly string[]; since: string }
  preferred?: PreferredProtocol
  launch: LaunchKind
  requiresNode?: string
  /** The platforms and architectures it has a program for; every one when not given. */
  builds?: Partial<Record<Platform, readonly string[]>>
  /** The oldest uv that resolves a uvx agent's dependencies, as a version. */
  requiresUv?: string
  /** Variables every launch adds. */
  env?: Record<string, string>
  /** Variables the launch of an added agent adds, which keep it apart from the default agent. */
  addedEnv?: Record<string, string>
  /**
   * `url` is where a harness that is not installed or lacks Node.js sends the user; `guide` is
   * its vendor's install page, which the install window links whatever the state.
   */
  install: { hint: HostKey; url: string; notice?: HostKey; guide?: string }
  /** Pushes `_auth/status_update` as it starts, naming its account. */
  reportsAccount?: boolean
  /**
   * Accounts its vendor moved to another harness, which it now refuses: the refusal's words, where
   * they went, who it is still for, and Kettu's message in place of the refusal, since signing in
   * again never helps.
   */
  movedAccounts?: MovedAccounts
  /** A known platform-specific caveat shown on the harness's page in Settings > Harnesses. */
  harnessNote?: {
    title: HostKey
    body: HostKey
    platforms?: readonly Platform[]
  }
  limitsReason?: LimitsReason
  /** Why no model API of the user's own runs on it, for its page; absent when one can. */
  modelApi?: { unsupported: ModelApiReason }
  /**
   * Its agent sign-in methods that send their page as a URL elicitation, which opens on the client
   * that asked, so a paired device may run them.
   */
  pageSignIns?: readonly string[]
  /**
   * Keeps MCP servers by name for each folder rather than each session, and names the session on
   * each tool call, so the artifacts service gives its process one token per folder.
   */
  mcpServersByName?: boolean
  /**
   * Drops MCP tools past a budget of its own and cannot call a dropped one, so Kettu's server
   * lists it only its core tools and a gateway that runs the rest.
   */
  toolGateway?: boolean
  /**
   * Declares MCP tools to its model only as it needs them, so Kettu's server lists it all of its
   * tools. Any other agent declares every tool it is given, so Kettu's server lists only its core
   * tools with `call_kettu_tool` for on-demand access to the rest.
   */
  defersMcpTools?: boolean
  /** How Kettu can install the harness's program for the user, by its vendor's routes. */
  installs?: BinaryInstalls
  /** The user's own CLI that runs: the SDK's for Claude Code, the program itself for Codex. */
  cli?: AdapterCli
  /** The variable that moves its configuration folder, which gives each agent a folder of its own. */
  configVariable?: string
  /**
   * Variables besides `configVariable` that an agent with a folder of its own also gets, made from
   * that folder, so what its harness keeps outside the folder `configVariable` moves, such as its
   * sign-in, stays in the agent's folder too.
   */
  folderVariables?: (folder: string) => Record<string, string>
  /**
   * Moves its configuration folder with a flag of its launch instead of a variable: an added
   * agent's process gets `flag <agent's folder>/<under>`. Its other commands have no such flag and
   * find the folder under the home folder, so for that agent they run with the home folder moved
   * to its folder (agy 1.5.17, whose print mode takes no `--gemini-dir`).
   */
  configFlag?: { flag: string; under: string }
  /**
   * The file in which it keeps MCP servers of its own, besides its settings file: `project` is a
   * project's own, relative to its folder, and `listCommand` lists them in a session.
   */
  mcpConfig?: { project: string; listCommand?: string }
  /** What Kettu knows of the models it lists, for an agent that picks who does a workflow step. */
  modelNotes?: readonly ModelNote[]
  /**
   * Whether the harness's model catalog is shared agent-wide or scoped per `(agent, folder)`.
   * Defaults to `'folder'` via `modelCatalogScopeOf`.
   */
  modelCatalogScope?: ModelCatalogScope
  /**
   * Custom model-options freshness policy for harnesses that watch external config files or read
   * models outside a hidden session; defaults to `GENERIC_OPTIONS_FRESHNESS`.
   */
  optionsFreshness?: OptionsFreshness
  /**
   * Shares its sign-in and session history with the vendor's own apps, so signing out and deleting
   * a session say what reaches them (agy 1.5.9 and the Antigravity app).
   */
  sharesSignIn?: true
  /**
   * A sign-in method that reads a key Kettu keeps from `variable`: shown as a key, and run once the
   * key is set, since the agent switches to the key only through `authenticate`. `name` is what the
   * agent calls it, for before its first start, when it has declared no methods yet.
   */
  keySignIn?: { method: string; variable: string; name: string }
  /** Its sign-in runs the program itself in a terminal, in place of the declared `replaces`. */
  terminalSignIn?: { replaces: readonly string[] }
  /**
   * Sign-ins its program runs in a terminal as `<program> <args>`, which its ACP mode does not
   * declare, offered first, each with the agent's folder.
   */
  terminalLogins?: readonly TerminalLogin[]
  /**
   * Its own commands that only add instructions to the prompt and that it takes together at the
   * start of one message, so the composer stacks them. List one only when the harness's own
   * documents or files show both; every other command stays one at a time.
   */
  stackableCommands?: readonly string[]
  /** 是否支持从本地会话存储直接读取精确上下文分类构成（无需中断当前回合）。 */
  readsContext?: boolean
  /** 是否在上下文弹窗中展示可加载 Skills 与 MCP 工具定义的 token 估算。 */
  contextEstimates?: boolean
}

/**
 * A model Kettu knows: matched by a model's id or menu value, ranked from 1 (smallest) up within
 * its harness, with its API price when confirmed and a line on when it fits.
 */
export interface ModelNote {
  /** Lowercase ids and menu values it is listed by, such as `claude-opus-5-5` and `opus`. */
  match: readonly string[]
  name: string
  rank: number
  /** US dollars per million tokens. */
  price?: { input: number; output: number }
  note: string
}

/** The note of a listed model, by its menu value or resolved id. */
export function modelNoteOf(
  notes: readonly ModelNote[] | undefined,
  model: { value: string; modelId?: string },
): ModelNote | null {
  const keys = [model.value, model.modelId]
    .filter((key): key is string => typeof key === 'string')
    .map((key) =>
      key
        .toLowerCase()
        .replace(/\[[^\]]*\]$/, '')
        .replace(/-\d{8}$/, ''),
    )
  return notes?.find((note) => keys.some((key) => note.match.includes(key))) ?? null
}

export interface TerminalLogin {
  id: string
  name: HostKey
  description: HostKey
  args: readonly string[]
  /** The methods its ACP mode declares that this one stands in for. */
  replaces?: readonly string[]
}

export interface MovedAccounts {
  refusal: RegExp
  to: HarnessId
  audience: HostKey
  refused: HostKey
}

export function protocolOf(def: AgentDefinition): AgentProtocol {
  return def.protocol ?? 'acp'
}

export function modelCatalogScopeOf(
  def: Pick<AgentDefinition, 'modelCatalogScope'> | undefined,
): ModelCatalogScope {
  return def?.modelCatalogScope ?? 'folder'
}

// Re-exported so a definition is still read from the catalog that lists it.
export {
  AMP,
  ANTIGRAVITY,
  AUGGIE,
  AUTOHAND,
  BOB,
  CLAUDE_CODE,
  CLINE,
  CODEBUDDY,
  CODEWHALE,
  CODEX,
  COPILOT,
  CURSOR,
  CORTEX_CODE,
  CORUST_AGENT,
  CROW_CLI,
  DEEPAGENTS,
  DEEPSEEK,
  DEVIN,
  DIMCODE,
  DIRAC,
  DROID,
  fakeAgent,
  FAST_AGENT,
  GEMINI,
  GLM,
  GOOSE,
  GROK,
  HERMES,
  KILO,
  KIMCHI,
  KIMI,
  MINIMAX,
  MINION,
  MUSE,
  JUNIE,
  MISTRAL_VIBE,
  NOVA,
  OMP,
  OPENCODE,
  PI,
  POOLSIDE,
  QODER,
  QODER_CN,
  QWEN,
  SIGIT,
  STAKPAK,
  VTCODE,
  ZCODE,
  KIRO,
  TRAE,
  DEVECO,
  DOUBAO,
  GITLAB_DUO,
}

/** The catalog; the fake agent exists only when main passes its path. */
export function buildCatalog(fakeAgentPath: string | null): AgentDefinition[] {
  const catalog = [
    CLAUDE_CODE,
    CODEX,
    OPENCODE,
    PI,
    DEEPSEEK,
    AUGGIE,
    CODEBUDDY,
    DEEPAGENTS,
    DIMCODE,
    DIRAC,
    GLM,
    NOVA,
    QODER,
    QODER_CN,
    SIGIT,
    AUTOHAND,
    ANTIGRAVITY,
    GEMINI,
    COPILOT,
    QWEN,
    GROK,
    CLINE,
    DROID,
    BOB,
    MINIMAX,
    CURSOR,
    KIMI,
    AMP,
    GOOSE,
    KILO,
    OMP,
    HERMES,
    MUSE,
    CODEWHALE,
    KIMCHI,
    DEVIN,
    CORTEX_CODE,
    CORUST_AGENT,
    CROW_CLI,
    JUNIE,
    MISTRAL_VIBE,
    POOLSIDE,
    STAKPAK,
    VTCODE,
    FAST_AGENT,
    MINION,
    ZCODE,
    KIRO,
    TRAE,
    DEVECO,
    DOUBAO,
    GITLAB_DUO,
  ]
  if (fakeAgentPath) {
    // Dev/test override: back listed built-in harnesses with the fake agent while keeping each
    // harness's own id and name so multi-agent scenarios can run without live credentials.
    const fakeHarnesses = new Set(
      (process.env.KETTU_FAKE_HARNESSES ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean),
    )
    if (fakeHarnesses.size > 0) {
      const base = fakeAgent(fakeAgentPath)
      for (let i = 0; i < catalog.length; i++) {
        const def = catalog[i]!
        if (fakeHarnesses.has(def.id)) {
          catalog[i] = {
            ...base,
            id: def.id,
            name: def.name,
            registryId: def.registryId,
            ...(def.modelCatalogScope ? { modelCatalogScope: def.modelCatalogScope } : {}),
            ...(def.optionsFreshness ? { optionsFreshness: def.optionsFreshness } : {}),
          }
        }
      }
    }
    catalog.push(fakeAgent(fakeAgentPath))
  }
  return catalog
}

/** Whether the harness carries agents besides its default one, each in a folder of its own. */
export function carriesAgents(def: AgentDefinition): boolean {
  return !!def.configVariable || !!def.configFlag
}

/**
 * Each agent's own configuration folder: every added agent's, and the one a default agent was
 * given before agents could be added. Other default agents use their harness's default folder.
 */
export function configFolders(
  catalog: readonly AgentDefinition[],
  settings: Pick<HostSettings, 'agents' | 'addedAgents'>,
): Partial<Record<AgentId, ConfigFolder>> {
  const folders: Partial<Record<AgentId, ConfigFolder>> = {}
  for (const def of catalog) {
    const folder = settings.agents[def.id]?.configDir
    if (def.configVariable && folder)
      folders[def.id] = configFolderOf(def, def.configVariable, folder)
  }
  for (const agent of settings.addedAgents) {
    const def = catalog.find((candidate) => candidate.id === harnessOf(agent.id))
    if (def?.configVariable)
      folders[agent.id] = configFolderOf(def, def.configVariable, agent.configDir)
  }
  return folders
}

function configFolderOf(def: AgentDefinition, variable: string, folder: string): ConfigFolder {
  const also = def.folderVariables?.(folder)
  return also ? { variable, path: folder, also } : { variable, path: folder }
}

/**
 * The variables that give a process the agent's own folder: `configVariable` and the ones made
 * from the folder, for a command that starts outside the agent's environment, such as a sign-in.
 */
export function folderEnvOf(def: AgentDefinition, folder: string): Record<string, string> {
  if (!def.configVariable) return {}
  return { [def.configVariable]: folder, ...def.folderVariables?.(folder) }
}

/** A command line as words, for display and for building terminal sign-in commands. */
export interface CommandWords {
  command: string
  args: string[]
  env: Record<string, string>
}

export interface LaunchSpec {
  /** An absolute path to the program. */
  command: string
  args: string[]
  /** Variables added for this agent only. */
  env: Record<string, string>
  /** True only for a resolved `.cmd` or `.bat` on Windows. */
  shell: boolean
  display: CommandWords
  /** The resolved binary executable when `command` is the runtime hosting the session router. */
  program?: string
  /** The user's own CLI this launch passes to the SDK, or runs itself. */
  cli?: string
  /** The version of Kettu's own install it runs: a package, a release archive or a uvx package. */
  version?: string
}

/** Kettu's own files a driver writes for an agent, such as Pi's extension, beside the installs. */
export const EXTENSIONS_FOLDER = '.extensions'

/** Where a package agent's version lives once installed, before detection says more. */
export function packageDir(
  adaptersDir: string,
  def: AgentDefinition,
  version: string,
): string | null {
  const { launch } = def
  if (launch.kind !== 'package') return null
  return path.join(adaptersDir, def.id, version, 'node_modules', launch.package)
}

/** How the launch reads to the user, before or after detection, at the version a start wants. */
export function displayCommand(
  def: AgentDefinition,
  nodeRuntime: NodeRuntime,
  binaryOverride: string | null,
  adaptersDir: string,
  sessionRouterPath: string | null = null,
  version: string | null = null,
): CommandWords {
  const { launch } = def
  if (binaryOverride && !def.cli && (launch.kind === 'package' || launch.kind === 'uvx')) {
    return { command: binaryOverride, args: launch.args ?? [], env: chosenEnv(def) }
  }
  switch (def.launch.kind) {
    case 'package': {
      const entry = version ? (packageDir(adaptersDir, def, version) ?? '') : def.launch.package
      if (def.launch.library)
        return { command: entry, args: [], env: { ...def.env, ...def.launch.env } }
      // A per-session agent reads as the router's own command line.
      const prefix =
        def.launch.perSession && sessionRouterPath
          ? [sessionRouterPath, ...sessionFlagArgs(def.launch.sessionFlag), 'node']
          : []
      const args = [...prefix, entry, ...(def.launch.args ?? [])]
      return { command: 'node', args, env: { ...def.env, ...def.launch.env } }
    }
    case 'binary':
      return {
        command: binaryOverride ?? def.launch.command,
        args: def.launch.args,
        env: { ...def.env },
      }
    case 'uvx':
      return {
        command: 'uvx',
        args: uvxLaunchArgs(def.launch.package, def.launch.args, version, def.launch.with),
        env: { ...def.env },
      }
    case 'node-script':
      return {
        command: nodeRuntime.command,
        args: [def.launch.script],
        env: { ...nodeRuntime.env },
      }
  }
}

/** What a package agent has installed, and what it needs to install the version it wants. */
export interface AdapterPlan {
  package: string
  /** The version a start wants (see `VersionChoice`); the first start installs it. */
  version: string
  /** Whether an install a start runs exists. */
  installed: boolean
  /**
   * The install a start runs: the wanted version, else the one that ran before or the newest;
   * for a vendor's package, the newest from the bundled version up.
   */
  current: InstalledAdapter | null
  /** Null only for an agent whose package is its CLI, which needs Node.js just to install. */
  node: string | null
  nodeVersion: string | null
  npm: string | null
  /**
   * For a vendor's own package, the newest install below its floor, which runs when the floor
   * cannot be installed.
   */
  fallback: { version: string; dir: string; spec: LaunchSpec } | null
}

/** The user's own program of a package harness, found but not run, and why. */
export interface UnusedProgram {
  installed: InstalledCli
  why: UnusedProgramReason
}

/** The program picked in Settings, in an app package whose update moved it, and where it is now. */
export type MovedBinary = NonNullable<AgentStatus['movedBinary']>

export type Detection =
  // `spec` is null for a package agent until its pinned version, or a newer one, is installed.
  | {
      state: 'available'
      spec: LaunchSpec | null
      adapter: AdapterPlan | null
      /**
       * The user's CLI that runs: for a harness with a `cli`, or the user's own program that runs
       * in place of what Kettu installs, the one picked in Settings included.
       */
      cli?: InstalledCli
      /** True when `cli` is a custom launcher/wrapper rather than the harness's own CLI binary. */
      cliCustomLauncher?: true
      /**
       * Kettu's own install of a registry release that a start runs: a release archive and its
       * folder, or a uvx package's version, which uv keeps. Absent when the user's program runs.
       */
      release?: { version: string; dir: string | null }
      unused?: UnusedProgram
      movedBinary?: MovedBinary
    }
  | {
      state: 'not-installed' | 'node-missing' | 'node-outdated'
      detail: string
      reason: HarnessReason
      /** The user's CLI when one was found that cannot run, such as one too old. */
      cli?: InstalledCli
      /** True when `cli` is a custom launcher/wrapper rather than the harness's own CLI binary. */
      cliCustomLauncher?: true
      unused?: UnusedProgram
      movedBinary?: MovedBinary
    }

/**
 * The actual executable for a binary harness, avoiding the Node/Electron runtime that hosts the
 * per-session router.
 */
export function binaryProgramOf(def: AgentDefinition, detection: Detection | null): string | null {
  if (!detection) return null
  if (detection.cli) return detection.cli.path
  if (def.launch.kind !== 'binary' || detection.state !== 'available' || !detection.spec) {
    return null
  }
  return detection.spec.program ?? detection.spec.command
}

/**
 * Whether detection found the user's own program: their CLI, or a binary outside `kettuDir`, where
 * Kettu keeps the programs it installs. One that is found but cannot run, such as a CLI too old or
 * a package harness's program at a version Kettu does not run, counts.
 */
export function userProgramFound(
  def: AgentDefinition,
  detection: Detection,
  kettuDir: string,
): boolean {
  if (detection.cli || detection.unused) return true
  if (detection.state !== 'available') return false
  const command = binaryProgramOf(def, detection)
  if (!command) return false
  const relative = path.relative(kettuDir, command)
  return relative === '' || relative.startsWith('..') || path.isAbsolute(relative)
}

/** `node <entry>`, or `node <router> node <entry>` for a per-session agent. */
export function packageSpec(
  node: string,
  entry: string,
  platform: Platform,
  env: Record<string, string> = {},
  prefix: string[] = [],
  args: string[] = [],
): LaunchSpec {
  const words = [...prefix, entry, ...args]
  return {
    command: node,
    args: words,
    env,
    shell: needsShell(node, platform),
    display: { command: node, args: words, env },
  }
}

/** A library's entry module, which its driver loads instead of a process running it. */
export function librarySpec(entry: string, env: Record<string, string>): LaunchSpec {
  return { command: entry, args: [], env, shell: false, display: { command: entry, args: [], env } }
}

/** `node <entry>` for an installed adapter. */
export async function installedSpec(
  def: AgentDefinition,
  /** The user's Node.js, which only a library runs without. */
  node: string | null,
  installed: InstalledAdapter,
  lookup: Omit<AdapterLookup, 'dir' | 'entry'>,
  extraEnv: Record<string, string> = {},
  sessionRouterPath: string | null = null,
): Promise<LaunchSpec> {
  const launch = def.launch
  const env = {
    ...def.env,
    ...(launch.kind === 'package' ? launch.env : {}),
    ...extraEnv,
  }
  if (launch.kind === 'package' && launch.library) return librarySpec(installed.entry, env)
  if (node === null) throw new Error(t('detect.nodeMissing', { agent: def.name }))
  const prefix =
    launch.kind === 'package' && launch.perSession && sessionRouterPath
      ? [sessionRouterPath, ...sessionFlagArgs(launch.sessionFlag), node]
      : []
  return packageSpec(
    node,
    installed.entry,
    lookup.platform,
    env,
    prefix,
    launch.kind === 'package' ? (launch.args ?? []) : [],
  )
}

export interface DetectContext {
  platform: Platform
  env: Env
  nodeRuntime: NodeRuntime
  binaryOverride: string | null
  node: NodeProbe
  /** `<userData>/agents`, where package agents and release archives are installed. */
  adaptersDir: string
  /** Which version of Kettu's own install a start runs; null for a harness Kettu never installs. */
  versions: VersionChoice | null
  /** The compatibility manifest's rule for the harness, which the user's own program must pass. */
  manifestRule?: HarnessRule | null
  /** The session router every per-session agent launches through; null in a test without one. */
  sessionRouterPath?: string | null
  isExecutable(file: string): Promise<boolean>
  listFolder?: ListFolder
  /** Identifies desktop GUI app binaries without spawning them; defaults to static file checks. */
  isDesktopApp?(file: string): Promise<boolean>
  isFile?(file: string): Promise<boolean>
  realpath?(file: string): Promise<string>
  installed?(agentId: AgentId, packageName: string): Promise<InstalledAdapter[]>
  /** The release archives Kettu has installed; read from disk when not given. */
  installedArchives?(agentId: AgentId): Promise<InstalledArchive[]>
  /** The uvx version an update recorded; read from disk when not given. */
  uvxVersion?(agentId: AgentId): Promise<string | null>
  /** Asks a CLI its version; without it, no installed CLI is looked for. */
  probeCli?: CliProbe
  cliFiles?: CliFiles
  /** The installed versions of a Windows app package; asked of Windows when not given. */
  packages?(name: string): Promise<InstalledPackage[]>
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}

/**
 * A binary agent whose program was found, from PATH, the chosen binary or Kettu's install, which
 * names its `version`.
 */
function binaryDetection(
  command: string,
  args: string[],
  platform: Platform,
  display: CommandWords,
  env: Record<string, string>,
  version?: string,
): Extract<Detection, { state: 'available' }> {
  return {
    state: 'available',
    spec: {
      command,
      args,
      env,
      shell: needsShell(command, platform),
      display: { ...display, env },
      ...(version ? { version } : {}),
    },
    adapter: null,
  }
}

/**
 * A per-session binary agent, run as `<node> <router> --folder-per-session <program> <args>`: the
 * router runs on the node runtime and starts each session's program in the session's folder.
 */
function routedDetection(
  program: string,
  launch: Extract<LaunchKind, { kind: 'binary' }>,
  ctx: Pick<DetectContext, 'nodeRuntime' | 'sessionRouterPath'>,
  display: CommandWords,
  env: Record<string, string>,
  version?: string,
): Extract<Detection, { state: 'available' }> {
  const runtime = ctx.nodeRuntime
  const flag = sessionFlagArgs(launch.sessionFlag)
  const valueFlags = (launch.sessionArgs ?? []).map((name) => `${SESSION_ARG}${name}`)
  return {
    state: 'available',
    spec: {
      command: runtime.command,
      args: [
        ctx.sessionRouterPath!,
        FOLDER_PER_SESSION,
        ...flag,
        ...valueFlags,
        program,
        ...launch.args,
      ],
      env: { ...runtime.env, ...env },
      shell: false,
      display: { ...display, env },
      program,
      ...(version ? { version } : {}),
    },
    adapter: null,
  }
}

type PackageLaunch = Extract<LaunchKind, { kind: 'package' }>

/** The installs of a package agent a start may run, the first it runs, and one below a floor. */
async function packageInstalls(
  def: AgentDefinition,
  launch: PackageLaunch,
  choice: VersionChoice,
  ctx: DetectContext,
): Promise<{ atPin: InstalledAdapter[]; other: InstalledAdapter | null }> {
  const installed = await (
    ctx.installed ?? ((id, name) => listInstalled(ctx.adaptersDir, id, name))
  )(def.id, launch.package)
  const { runs, below } = orderInstalls(installed, choice)
  return { atPin: runs, other: below }
}

/**
 * Whether an already-installed managed package's own `package.json` `engines.node` accepts the
 * host's Node.js version, so a compatible older install keeps running when the catalog baseline
 * raised `requiresNode` for a newer release line.
 */
async function installedPackageNodeOk(
  install: InstalledAdapter,
  packageName: string,
  nodeVersion: string,
  platform: Platform,
  files: CliFiles,
): Promise<boolean> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const manifestPath = p.join(
    install.dir,
    'node_modules',
    ...packageName.split('/'),
    'package.json',
  )
  const raw = await files.readText(manifestPath, 64 * 1024).catch(() => null)
  if (!raw) return false
  let enginesNode: unknown
  try {
    const parsed = JSON.parse(raw) as { engines?: { node?: unknown } }
    enginesNode = parsed?.engines?.node
  } catch {
    return false
  }
  if (typeof enginesNode !== 'string' || enginesNode.trim() === '') return false
  const cleanNode = nodeVersion.trim().replace(/^v/i, '')
  return inNpmRange(cleanNode, enginesNode) || satisfiesNode(nodeVersion, enginesNode)
}

/**
 * The install a start runs and the CLI version it needs. An SDK pins its CLI, so it is the newest
 * install the user's CLI fits; when none does, the pin installs on the first start, and only a
 * pinned install the CLI does not fit either makes the CLI too old.
 */
async function installForCli(
  cli: AdapterCli,
  launch: PackageLaunch,
  wanted: string,
  installs: { atPin: InstalledAdapter[]; other: InstalledAdapter | null },
  found: InstalledCli,
  files: CliFiles,
): Promise<{ current: InstalledAdapter | null; minimum: string | null | undefined }> {
  const minimumOf = async (install: InstalledAdapter) =>
    (await cli.minimum?.(install.dir, launch.package, files)) ?? cli.oldest ?? null
  const [newest] = installs.atPin
  // Until the pinned version is installed, the older install a start falls back to says it.
  if (!newest) {
    return {
      current: null,
      minimum: installs.other ? await minimumOf(installs.other) : (cli.oldest ?? undefined),
    }
  }
  // A program the environment names runs whatever its version.
  if (!cli.pinsVersion || !found.version || found.variable) {
    return { current: newest, minimum: await minimumOf(newest) }
  }
  for (const install of installs.atPin) {
    const minimum = await minimumOf(install)
    if (minimum === null || compareVersions(found.version, minimum) >= 0) {
      return { current: install, minimum }
    }
  }
  const pinned = installs.atPin.find((install) => install.version === wanted)
  return { current: null, minimum: pinned ? await minimumOf(pinned) : undefined }
}

/** Why the user's CLI cannot run, in the user's terms, or null when it can. */
function cliDetail(def: AgentDefinition, cli: AdapterCli, installed: InstalledCli): string | null {
  return cliProblem(def, cli, installed)?.detail ?? null
}

/** The user's CLI's problem as detection says it: the sentence and its reason. */
function cliProblem(
  def: AgentDefinition,
  cli: AdapterCli,
  installed: InstalledCli,
): { detail: string; reason: HarnessReason } | null {
  const problem = installed.problem
  if (!problem) return null
  const agent = def.name
  const { path: file, version } = installed
  switch (problem.kind) {
    case 'unsupported':
      if (problem.reason === 'windows-shim') {
        const exe = `${cli.command}.exe`
        const winget = def.installs?.winget
          ? formatCommand({ command: 'winget', args: ['install', def.installs.winget] }, 'win32')
          : null
        const script = def.installs?.scriptWin
          ? `irm ${quotePowerShell(def.installs.scriptWin)} | iex`
          : null
        const detail =
          winget && script
            ? t('detect.cliWindowsShimBoth', { agent, path: file, exe, winget, script })
            : winget
              ? t('detect.cliWindowsShimWinget', { agent, path: file, exe, winget })
              : script
                ? t('detect.cliWindowsShimScript', { agent, path: file, exe, script })
                : t('detect.cliWindowsShim', { agent, path: file, exe })
        return {
          detail,
          reason: { kind: 'cannot-run', why: t('detect.why.windowsShim', { path: file, exe }) },
        }
      }
      return {
        detail: t('detect.cliUnsupported', { agent, path: file }),
        reason: { kind: 'cannot-run', why: t('detect.why.needsShell', { path: file }) },
      }
    case 'failed':
      return {
        detail: t('detect.cliFailed', { agent, reason: problem.reason }),
        reason: {
          kind: 'cannot-run',
          why: t('detect.why.versionUnread', { command: cli.command, reason: problem.reason }),
          ...(problem.output ? { output: problem.output } : {}),
          ...(problem.cause ? { cause: problem.cause } : {}),
        },
      }
    case 'too-old':
      return {
        detail: t('detect.cliOutdated', {
          agent,
          command: cli.command,
          required: problem.minimum,
          installed: version ?? '?',
        }),
        reason: { kind: 'too-old', minimum: problem.minimum, installed: version },
      }
  }
}

/**
 * The user's CLI as found, the first that is `usable` when several are, or the detection that says
 * it is missing.
 */
async function findUserCli(
  def: AgentDefinition,
  cli: AdapterCli,
  ctx: DetectContext,
  usable: (found: FoundCli) => boolean | Promise<boolean>,
): Promise<{ found: FoundCli } | { missing: Detection }> {
  const files = ctx.cliFiles ?? CLI_FILES
  const found = ctx.probeCli
    ? await findInstalledCli(cli, { ...ctx, files, probe: ctx.probeCli }, usable)
    : null
  if (!found) {
    return {
      missing: {
        state: 'not-installed',
        detail: t('detect.cliMissing', { agent: def.name, command: cli.command }),
        reason: { kind: 'not-installed' },
      },
    }
  }
  return { found }
}

/** The user's CLI, or the detection that says it is missing or cannot run. */
async function userCli(
  def: AgentDefinition,
  cli: AdapterCli,
  ctx: DetectContext,
  minimum: string | null | undefined,
): Promise<{ found: FoundCli } | { missing: Detection }> {
  const check = (found: FoundCli) => checkUserCli(def, cli, found, minimum)
  const result = await findUserCli(def, cli, ctx, (found) => 'found' in check(found))
  return 'missing' in result ? result : check(result.found)
}

/** The CLI found, or the detection that says it cannot run, such as one below `minimum`. */
function checkUserCli(
  def: AgentDefinition,
  cli: AdapterCli,
  found: FoundCli,
  minimum: string | null | undefined,
): { found: FoundCli } | { missing: Detection } {
  const installed = checkCli(found.installed, minimum)
  const problem = cliProblem(def, cli, installed)
  // A program the environment names is the user's choice, and runs whatever its version.
  if (problem && !installed.variable) {
    return {
      missing: {
        state: 'not-installed',
        ...problem,
        cli: installed,
        ...(found.customLauncher ? { cliCustomLauncher: true as const } : {}),
      },
    }
  }
  return { found: { ...found, installed } }
}

/** `missing`, naming the npm command that replaces a Windows shim with the native program. */
async function withNpmUpdate(
  def: AgentDefinition,
  missing: Detection,
  files: CliFiles,
): Promise<Detection> {
  if (missing.state === 'available' || !def.installs) return missing
  const { path: shim, problem } = missing.cli ?? {}
  if (!shim || problem?.kind !== 'unsupported' || problem.reason !== 'windows-shim') return missing
  const text = await files.readText(shim, SHIM_LIMIT).catch(() => null)
  const target = text === null ? null : shimTarget(text, shim)
  const command = target && npmShimUpdateCommand(def.installs, shim, target)
  if (!command) return missing
  return { ...missing, detail: t('detect.cliWindowsShimNpm', { detail: missing.detail, command }) }
}

/** What every launch of the harness's own program adds. */
function chosenEnv(def: AgentDefinition): Record<string, string> {
  return { ...def.env, ...(def.launch.kind === 'package' ? def.launch.env : {}) }
}

/** A detection that runs the user's own program, in place of what Kettu installs. */
function ownProgramDetection(
  def: AgentDefinition,
  launch: Extract<LaunchKind, { kind: 'package' | 'uvx' }>,
  found: FoundCli,
  ctx: Pick<DetectContext, 'platform' | 'nodeRuntime' | 'sessionRouterPath'>,
): Detection {
  const command = found.runner ?? found.installed.path
  const args = [
    ...(found.runner ? [...(found.runnerArgs ?? []), found.installed.path] : []),
    ...(launch.args ?? []),
  ]
  const env = { ...chosenEnv(def), ...found.env }
  if (launch.kind === 'package' && launch.perSession) {
    // A per-session package harness runs through the router without --folder-per-session so each
    // session gets an isolated process while staying in the host's home directory.
    if (!ctx.sessionRouterPath) {
      const why = t('detect.why.noRouter')
      return {
        state: 'not-installed',
        detail: t('detect.noRouter', { agent: def.name }),
        reason: { kind: 'cannot-run', why },
        cli: found.installed,
      }
    }
    const runtime = ctx.nodeRuntime
    return {
      state: 'available',
      spec: {
        command: runtime.command,
        args: [ctx.sessionRouterPath, ...sessionFlagArgs(launch.sessionFlag), command, ...args],
        env: { ...runtime.env, ...env },
        shell: false,
        display: { command, args, env },
        program: found.installed.path,
      },
      adapter: null,
      cli: found.installed,
    }
  }
  return {
    state: 'available',
    spec: {
      command,
      args,
      env,
      shell: needsShell(command, ctx.platform),
      display: { command, args, env },
    },
    adapter: null,
    cli: found.installed,
  }
}

/** The versions of a package harness's own program Kettu runs, as an npm range; null for any. */
export function programRange(launch: PackageLaunch): string | null {
  const bounds = [launch.updates, launch.minimum && `>=${launch.minimum}`].filter(Boolean)
  return bounds.length > 0 ? bounds.join(' ') : null
}

/**
 * The user's own install of a package harness's command: the detection that runs it, or why it
 * does not run; null when none was found.
 */
async function userPackageProgram(
  def: AgentDefinition,
  launch: PackageLaunch & { command: string },
  ctx: DetectContext,
): Promise<{ detection: Detection } | { unused: UnusedProgram } | null> {
  if (!ctx.probeCli) return null
  const cli = packageCli(launch.command, launch.installedAt)
  const files = ctx.cliFiles ?? CLI_FILES
  const range = programRange(launch)
  const why = ({ installed }: FoundCli): UnusedProgramReason | null => {
    const detail = cliDetail(def, cli, installed)
    if (detail || !installed.version) return { kind: 'unusable', detail: detail ?? '' }
    if (range && !inNpmRange(installed.version, range)) return { kind: 'range', range }
    if (!usable(ctx.manifestRule ?? null, installed.version)) return { kind: 'manifest' }
    return null
  }
  const found = await findInstalledCli(
    cli,
    { ...ctx, binaryOverride: null, files, probe: ctx.probeCli },
    (candidate) => why(candidate) === null,
  )
  if (!found) return null
  const unused = why(found)
  if (unused) return { unused: { installed: found.installed, why: unused } }
  return { detection: ownProgramDetection(def, launch, found, ctx) }
}

type Unavailable = Exclude<Detection, { state: 'available' }>

/** The program picked in Settings cannot be run. */
function chosenUnusable(def: AgentDefinition, chosen: string): Unavailable {
  return {
    state: 'not-installed',
    detail: t('detect.programUnusable', { agent: def.name, path: chosen }),
    reason: { kind: 'cannot-run', why: t('detect.why.chosenUnusable', { path: chosen }) },
  }
}

/** The program picked in Settings is no longer where it was; one of its name may be on PATH. */
async function chosenGone(
  def: AgentDefinition,
  chosen: string,
  ctx: DetectContext,
): Promise<Unavailable> {
  const found = await sameNameOnPath(def, chosen, ctx)
  const words = { agent: def.name, path: chosen }
  return {
    state: 'not-installed',
    detail: found
      ? t('detect.programGoneFound', { ...words, found })
      : t('detect.programGone', words),
    reason: {
      kind: 'cannot-run',
      why: t('detect.why.chosenGone', { path: chosen }),
      missing: { path: chosen, found },
    },
  }
}

/** The first program on PATH of the picked one's name that the harness could run. */
async function sameNameOnPath(
  def: AgentDefinition,
  chosen: string,
  ctx: DetectContext,
): Promise<string | null> {
  const files = ctx.cliFiles ?? CLI_FILES
  for await (const file of findCommands(commandOf(chosen, ctx.platform), ctx)) {
    if (await isDesktopApp(file, ctx)) continue
    if (
      def.cli?.requiresNativeWindowsBinary &&
      needsShell(file, ctx.platform) &&
      !(await def.cli.resolve(file, ctx.platform, files, ctx.node.nodePath, ctx.env))
    ) {
      continue
    }
    return file
  }
  return null
}

/** Whether `file` is a desktop GUI application binary rather than a CLI executable. */
function isDesktopApp(file: string, ctx: DetectContext): Promise<boolean> {
  return ctx.isDesktopApp ? ctx.isDesktopApp(file) : isDesktopAppBinary(file, ctx.platform)
}

/** The program picked in Settings or found on PATH is a desktop GUI app, not a CLI binary. */
function chosenDesktopApp(def: AgentDefinition, chosen: string): Unavailable {
  const command =
    def.cli?.command ??
    (def.launch.kind === 'binary' || def.launch.kind === 'package' ? def.launch.command : null)
  return {
    state: 'not-installed',
    detail: command
      ? t('detect.programDesktopAppCommand', { agent: def.name, path: chosen, command })
      : t('detect.programDesktopApp', { agent: def.name, path: chosen }),
    reason: {
      kind: 'cannot-run',
      why: command
        ? t('detect.why.desktopAppCommand', { path: chosen, command })
        : t('detect.why.desktopApp', { path: chosen }),
    },
  }
}

/** No version of the harness fits this computer. */
/** Whether the harness has a program for this computer, so Kettu may offer to install it. */
export function hasBuild(
  def: Pick<AgentDefinition, 'builds'>,
  platform: Platform,
  arch: string = process.arch,
): boolean {
  return !def.builds || (def.builds[platform]?.includes(arch) ?? false)
}

export function noVersion(def: AgentDefinition): Unavailable {
  return {
    state: 'not-installed',
    detail: t('detect.noVersion', { agent: def.name }),
    reason: { kind: 'no-version' },
  }
}

/** The Node.js version the harness needs at least, as `22.19.0`; null when it names none. */
function nodeMinimum(def: AgentDefinition): string | null {
  return def.requiresNode?.replace(/^>=\s*/, '') ?? null
}

/**
 * Node.js was not found, or the node found did not answer `--version`, which says which. `missing`
 * is what to say when none was found: the harness runs on it, or only npm, to install it, does.
 */
function nodeMissing(
  def: AgentDefinition,
  node: NodeProbe,
  missing: 'detect.nodeMissing' | 'detect.nodeToInstall',
): Unavailable {
  const minimum = nodeMinimum(def)
  if (node.nodePath) {
    return {
      state: 'node-missing',
      detail: t('detect.nodeUnreadable', {
        agent: def.name,
        path: node.nodePath,
        reason: node.nodeError || t('detect.printedNothing'),
      }),
      reason: { kind: 'needs-node', minimum, installed: null, unreadable: true },
    }
  }
  return {
    state: 'node-missing',
    detail: t(missing, { agent: def.name }),
    reason: { kind: 'needs-node', minimum, installed: null },
  }
}

/**
 * Finds what an agent needs without starting it, so it can run at startup and on demand. Before
 * what Kettu installs, a package or uvx harness runs the program picked in Settings, whatever its
 * version, or for Claude Code passes it to the SDK; then a package harness runs the user's own
 * install of its command when Kettu runs its version.
 */
export async function detectAgent(def: AgentDefinition, ctx: DetectContext): Promise<Detection> {
  const chosen = ctx.binaryOverride
  if (!chosen) return detectProgram(def, ctx)
  const files = ctx.cliFiles ?? CLI_FILES
  const located = await locateChosen(chosen, {
    platform: ctx.platform,
    fileState: async (file) =>
      (await ctx.isExecutable(file)) || (await files.isFile(file)) ? 'there' : fileState(file),
    packages: ctx.packages ?? ((name) => installedPackages(name, ctx.env)),
  })
  if (located === null) return chosenGone(def, chosen, ctx)
  const detection = await detectProgram(def, { ...ctx, binaryOverride: located })
  return located === chosen
    ? detection
    : { ...detection, movedBinary: { from: chosen, to: located } }
}

/** Finds what the harness needs, with the program picked in Settings where it is now. */
async function detectProgram(def: AgentDefinition, ctx: DetectContext): Promise<Detection> {
  const { launch } = def
  const chosen = ctx.binaryOverride
  if (chosen && (launch.kind === 'package' || launch.kind === 'uvx')) {
    const files = ctx.cliFiles ?? CLI_FILES
    const isScriptOverride = isNodeScriptFile(chosen)
    const executable = await ctx.isExecutable(chosen)
    const canRunOverride = executable || (isScriptOverride && (await files.isFile(chosen)))
    if (!canRunOverride) return chosenUnusable(def, chosen)
    if (await isDesktopApp(chosen, ctx)) return chosenDesktopApp(def, chosen)
    if (!def.cli) {
      const resolved = isScriptOverride
        ? await resolveNodeScriptCli(chosen, ctx.platform, files, ctx.node.nodePath)
        : launch.kind === 'package' && launch.command && needsShell(chosen, ctx.platform)
          ? await packageCli(launch.command, launch.installedAt).resolve(
              chosen,
              ctx.platform,
              files,
              ctx.node.nodePath,
              ctx.env,
            )
          : null
      if (
        isScriptOverride &&
        (!resolved || (!resolved.runner && (ctx.platform === 'win32' || !executable)))
      ) {
        return !ctx.node.nodePath
          ? nodeMissing(def, ctx.node, 'detect.nodeMissing')
          : chosenUnusable(def, chosen)
      }
      if (resolved) {
        const probeEnv = { ...ctx.env, ...resolved.env }
        const runnerArgs = resolved.runnerArgs?.length ? resolved.runnerArgs : undefined
        const asked = ctx.probeCli
          ? resolved.runner
            ? await ctx.probeCli(resolved.runner, probeEnv, [...(runnerArgs ?? []), resolved.path])
            : await ctx.probeCli(resolved.path, probeEnv)
          : null
        const version = asked && 'version' in asked ? asked.version : null
        const installed = { path: resolved.path, version, variable: null, problem: null }
        return ownProgramDetection(
          def,
          launch,
          {
            installed,
            env: resolved.env,
            ...(resolved.runner ? { runner: resolved.runner } : {}),
            ...(runnerArgs ? { runnerArgs } : {}),
          },
          ctx,
        )
      }
      const asked = ctx.probeCli ? await ctx.probeCli(chosen, ctx.env) : null
      const version = asked && 'version' in asked ? asked.version : null
      const installed = { path: chosen, version, variable: null, problem: null }
      return ownProgramDetection(def, launch, { installed, env: {} }, ctx)
    }
  }
  if (launch.kind === 'package' && launch.command && !def.cli) {
    const own = await userPackageProgram(def, { ...launch, command: launch.command }, ctx)
    if (own && 'detection' in own) return own.detection
    if (own) return { ...(await detectInstall(def, ctx)), unused: own.unused }
  }
  return detectInstall(def, ctx)
}

/** Finds Kettu's own install of the harness, or its program on PATH. */
async function detectInstall(def: AgentDefinition, ctx: DetectContext): Promise<Detection> {
  const choice = ctx.versions
  const display = displayCommand(
    def,
    ctx.nodeRuntime,
    ctx.binaryOverride,
    ctx.adaptersDir,
    ctx.sessionRouterPath ?? null,
    choice?.wanted ?? null,
  )
  const launch = def.launch
  switch (launch.kind) {
    case 'package': {
      const { nodePath, nodeVersion, npmPath } = ctx.node
      const { library } = launch
      if (!choice) return noVersion(def)
      const installs = await packageInstalls(def, launch, choice, ctx)
      const { other } = installs
      let current: InstalledAdapter | null = installs.atPin[0] ?? null
      const files = ctx.cliFiles ?? CLI_FILES
      // Only the user's own CLI runs: one missing or too old is said before anything installs.
      let cli: FoundCli | null = null
      if (def.cli) {
        const theirs = def.cli
        const check = async (found: FoundCli) => {
          const runs = await installForCli(
            theirs,
            launch,
            choice.wanted,
            installs,
            found.installed,
            files,
          )
          return { runs, result: checkUserCli(def, theirs, found, runs.minimum) }
        }
        const found = await findUserCli(
          def,
          theirs,
          ctx,
          async (candidate) => 'found' in (await check(candidate)).result,
        )
        if ('missing' in found) return found.missing
        const { runs, result } = await check(found.found)
        current = runs.current
        if ('missing' in result) return withNpmUpdate(def, result.missing, files)
        cli = result.found
      }
      // A library runs in the host, so the user's Node.js only runs npm, to install it.
      if (!library && (!nodePath || !nodeVersion)) {
        return nodeMissing(def, ctx.node, 'detect.nodeMissing')
      }
      let effectiveOther = other
      if (
        !library &&
        nodeVersion &&
        def.requiresNode &&
        !satisfiesNode(nodeVersion, def.requiresNode)
      ) {
        const runnableCurrent =
          current &&
          (await installedPackageNodeOk(current, launch.package, nodeVersion, ctx.platform, files))
            ? current
            : null
        const runnableFallback =
          !runnableCurrent &&
          other &&
          (await installedPackageNodeOk(other, launch.package, nodeVersion, ctx.platform, files))
            ? other
            : null
        if (!runnableCurrent && !runnableFallback) {
          const minimum = nodeMinimum(def)
          return {
            state: 'node-outdated',
            detail: t('detect.nodeOutdated', {
              agent: def.name,
              required: minimum ?? '',
              installed: nodeVersion,
            }),
            reason: { kind: 'needs-node', minimum, installed: nodeVersion },
          }
        }
        // Keep a compatible older managed install (such as dsh 0.2.x on Node 24.9–24.22.2) running
        // directly instead of forcing a baseline upgrade that requires a newer Node.js.
        if (runnableFallback) {
          current = runnableFallback
          effectiveOther = null
        }
      }
      if (!current && !effectiveOther && (!nodePath || !nodeVersion)) {
        return nodeMissing(def, ctx.node, 'detect.nodeToInstall')
      }
      if (!current && !npmPath && !effectiveOther) {
        return {
          state: 'not-installed',
          detail: t('detect.npmMissing', { agent: def.name, hint: t(def.install.hint) }),
          reason: { kind: 'needs-npm' },
        }
      }
      // A per-session agent runs only through the router, which every packaged build carries.
      if (launch.perSession && !ctx.sessionRouterPath) {
        const why = t('detect.why.noRouter')
        return {
          state: 'not-installed',
          detail: t('detect.noRouter', { agent: def.name }),
          reason: { kind: 'cannot-run', why },
        }
      }
      const prefix =
        launch.perSession && ctx.sessionRouterPath && nodePath
          ? [ctx.sessionRouterPath, ...sessionFlagArgs(launch.sessionFlag), nodePath]
          : []
      const lookup = {
        platform: ctx.platform,
        env: ctx.env,
        ...(ctx.isFile ? { isFile: ctx.isFile } : {}),
        ...(ctx.realpath ? { realpath: ctx.realpath } : {}),
      }
      // A program the environment names reaches the adapter by itself.
      const passed = cli && !cli.installed.variable ? cli : null
      const specFor = async (install: InstalledAdapter): Promise<LaunchSpec | null> => {
        const spec = await launchFor(install)
        return spec && { ...spec, version: install.version }
      }
      const launchFor = async (install: InstalledAdapter): Promise<LaunchSpec | null> => {
        if (passed && def.cli) {
          const env = {
            ...def.env,
            ...(launch.kind === 'package' ? launch.env : {}),
            ...passed.env,
            ...(def.cli.variable ? { [def.cli.variable]: passed.installed.path } : {}),
          }
          if (launch.library) {
            return { ...librarySpec(install.entry, env), cli: passed.installed.path }
          }
          if (!nodePath) return null
          return {
            ...packageSpec(
              nodePath,
              install.entry,
              ctx.platform,
              env,
              prefix,
              launch.kind === 'package' ? (launch.args ?? []) : [],
            ),
            cli: passed.installed.path,
          }
        }
        return installedSpec(def, nodePath, install, lookup, {}, ctx.sessionRouterPath ?? null)
      }
      const spec = current ? await specFor(current) : null
      const fallbackSpec = effectiveOther ? await specFor(effectiveOther) : null
      return {
        state: 'available',
        spec,
        adapter: {
          package: launch.package,
          version: choice.wanted,
          installed: !!current,
          current: current ?? null,
          node: nodePath,
          nodeVersion,
          npm: npmPath,
          fallback:
            effectiveOther && fallbackSpec
              ? { version: effectiveOther.version, dir: effectiveOther.dir, spec: fallbackSpec }
              : null,
        },
        ...(cli ? { cli: cli.installed } : {}),
        ...(cli?.customLauncher ? { cliCustomLauncher: true as const } : {}),
      }
    }
    case 'binary': {
      const env = { ...def.env }
      // A harness that runs the user's CLI itself, such as Codex, finds it as the SDK would.
      if (def.cli && !ctx.binaryOverride) {
        const result = await userCli(def, def.cli, ctx, def.cli.oldest ?? null)
        if ('missing' in result) return result.missing
        const { installed, env: cliEnv, runner, runnerArgs } = result.found
        const command = runner ?? installed.path
        const args = [...(runner ? [...(runnerArgs ?? []), installed.path] : []), ...launch.args]
        const runEnv = { ...env, ...cliEnv }
        const cliDisplay = runner ? { command, args, env: runEnv } : { ...display, env: runEnv }
        if (launch.perSession && ctx.sessionRouterPath) {
          return {
            ...routedDetection(command, { ...launch, args }, ctx, cliDisplay, runEnv),
            cli: installed,
            ...(result.found.customLauncher ? { cliCustomLauncher: true as const } : {}),
          }
        }
        return {
          ...binaryDetection(command, args, ctx.platform, cliDisplay, runEnv),
          cli: installed,
          ...(result.found.customLauncher ? { cliCustomLauncher: true as const } : {}),
        }
      }
      if (ctx.binaryOverride) {
        const files = ctx.cliFiles ?? CLI_FILES
        const isScriptOverride = isNodeScriptFile(ctx.binaryOverride)
        const executable = await ctx.isExecutable(ctx.binaryOverride)
        const canRunOverride =
          executable || (isScriptOverride && (await files.isFile(ctx.binaryOverride)))
        if (!canRunOverride) {
          return chosenUnusable(def, ctx.binaryOverride)
        }
        if (await isDesktopApp(ctx.binaryOverride, ctx)) {
          return chosenDesktopApp(def, ctx.binaryOverride)
        }
        const isWindowsShimOverride = needsShell(ctx.binaryOverride, ctx.platform)
        const resolvedOverride =
          (isScriptOverride || isWindowsShimOverride) && def.cli
            ? await def.cli.resolve(
                ctx.binaryOverride,
                ctx.platform,
                files,
                ctx.node.nodePath,
                ctx.env,
              )
            : isScriptOverride
              ? await resolveNodeScriptCli(
                  ctx.binaryOverride,
                  ctx.platform,
                  files,
                  ctx.node.nodePath,
                )
              : null
        if (!resolvedOverride) {
          if (def.cli && isWindowsShimOverride && def.cli.requiresNativeWindowsBinary) {
            const installed: InstalledCli = {
              path: ctx.binaryOverride,
              version: null,
              variable: null,
              problem: { kind: 'unsupported', reason: 'windows-shim' },
            }
            const problem = cliProblem(def, def.cli, installed)!
            return { state: 'not-installed', ...problem, cli: installed }
          }
          if (isScriptOverride && ctx.platform === 'win32') {
            if (!def.cli?.requiresNativeWindowsBinary && !ctx.node.nodePath) {
              return nodeMissing(def, ctx.node, 'detect.nodeMissing')
            }
            return chosenUnusable(def, ctx.binaryOverride)
          }
        }
        if (
          isScriptOverride &&
          resolvedOverride &&
          !resolvedOverride.runner &&
          isNodeScriptFile(resolvedOverride.path) &&
          (ctx.platform === 'win32' || !executable)
        ) {
          if (!def.cli?.requiresNativeWindowsBinary && !ctx.node.nodePath) {
            return nodeMissing(def, ctx.node, 'detect.nodeMissing')
          }
          return chosenUnusable(def, ctx.binaryOverride)
        }
        const targetPath = resolvedOverride?.path ?? ctx.binaryOverride
        if (
          targetPath !== ctx.binaryOverride &&
          !resolvedOverride?.runner &&
          (await isDesktopApp(targetPath, ctx))
        ) {
          return chosenDesktopApp(def, targetPath)
        }
        const overrideRunner = resolvedOverride?.runner
        const overrideRunnerArgs = resolvedOverride?.runnerArgs ?? []
        const command = overrideRunner ?? targetPath
        const args = [
          ...(overrideRunner ? [...overrideRunnerArgs, targetPath] : []),
          ...launch.args,
        ]
        const runEnv = resolvedOverride ? { ...env, ...resolvedOverride.env } : env
        const overrideDisplay = overrideRunner
          ? { command, args, env: runEnv }
          : { ...display, env: runEnv }
        // Probe the chosen executable with `--version` so Settings and update checks see its real
        // version even when launched through the per-session router.
        let cli: InstalledCli | undefined
        if (ctx.probeCli) {
          const probeEnv = resolvedOverride ? { ...ctx.env, ...resolvedOverride.env } : ctx.env
          const asked = overrideRunner
            ? await ctx.probeCli(overrideRunner, probeEnv, [...overrideRunnerArgs, targetPath])
            : await ctx.probeCli(targetPath, probeEnv)
          const version = 'version' in asked ? asked.version : null
          cli = { path: targetPath, version, variable: null, problem: null }
        }
        const detected =
          launch.perSession && ctx.sessionRouterPath
            ? routedDetection(command, { ...launch, args }, ctx, overrideDisplay, runEnv)
            : binaryDetection(command, args, ctx.platform, overrideDisplay, runEnv)
        return cli ? { ...detected, cli } : detected
      }
      let program: string | null = null
      let desktopMatch: string | null = null
      for await (const candidate of findCommands(launch.command, ctx)) {
        if (await isDesktopApp(candidate, ctx)) {
          desktopMatch ??= candidate
          continue
        }
        program = candidate
        break
      }
      if (program) {
        if (launch.perSession && ctx.sessionRouterPath) {
          return routedDetection(program, launch, ctx, display, env)
        }
        return binaryDetection(program, launch.args, ctx.platform, display, env)
      }
      if (desktopMatch) return chosenDesktopApp(def, desktopMatch)
      // The user's own copy wins, so their sign-in and configuration stay; without one,
      // Kettu's archive install runs: the version wanted, else the one that ran before.
      if (def.installs?.archive && choice) {
        const installs = await (
          ctx.installedArchives ?? ((id) => listArchiveInstalls(ctx.adaptersDir, id))
        )(def.id)
        for (const installed of orderInstalls(installs, choice).runs) {
          try {
            const command = programPath(installed.dir, installed.cmd, ctx.platform)
            if (!(await ctx.isExecutable(command))) continue
            const display = { command, args: installed.args, env }
            const { version, dir } = installed
            const detected =
              launch.perSession && ctx.sessionRouterPath
                ? routedDetection(
                    command,
                    { ...launch, args: installed.args },
                    ctx,
                    display,
                    env,
                    version,
                  )
                : binaryDetection(command, installed.args, ctx.platform, display, env, version)
            return {
              ...detected,
              release: { version, dir },
            }
          } catch {
            // A record whose command leaves the install folder is no install.
          }
        }
      }
      if (!hasBuild(def, ctx.platform)) return noVersion(def)
      return {
        state: 'not-installed',
        detail: t('detect.commandMissing', { command: launch.command, hint: t(def.install.hint) }),
        reason: { kind: 'not-installed' },
      }
    }
    case 'uvx': {
      const program = await findCommand('uvx', ctx)
      if (!program) {
        return {
          state: 'not-installed',
          detail: t('detect.commandMissing', { command: 'uvx', hint: t(def.install.hint) }),
          reason: { kind: 'needs-uv', minimum: def.requiresUv ?? null, installed: null },
        }
      }
      if (!choice) return noVersion(def)
      // An older uv fails on the first run with its resolver's words, so it is said here. A uv
      // that will not say its version is left to start.
      if (def.requiresUv && ctx.probeCli) {
        const asked = await ctx.probeCli(program, ctx.env)
        if ('version' in asked && compareVersions(asked.version, def.requiresUv) < 0) {
          return {
            state: 'not-installed',
            detail: t('detect.uvOutdated', {
              agent: def.name,
              required: def.requiresUv,
              installed: asked.version,
            }),
            reason: { kind: 'needs-uv', minimum: def.requiresUv, installed: asked.version },
          }
        }
      }
      // uv keeps what it fetched; only a version Kettu installed or previously ran counts as
      // installed, so having uv on PATH never marks uvx harnesses as installed by default.
      const fetched = await (ctx.uvxVersion ?? ((id) => readUvxVersion(ctx.adaptersDir, id)))(
        def.id,
      )
      const known = [fetched, choice.ran].flatMap((v, at) =>
        v ? [{ version: v, installedAt: -at }] : [],
      )
      const version = orderInstalls(known, choice).runs[0]?.version ?? null
      if (!version) {
        return {
          state: 'not-installed',
          detail: t('detect.uvxNotInstalled', { agent: def.name }),
          reason: { kind: 'not-installed' },
        }
      }
      const args = uvxLaunchArgs(launch.package, launch.args, version, launch.with)
      return {
        state: 'available',
        spec: {
          command: program,
          args,
          env: { ...def.env },
          shell: needsShell(program, ctx.platform),
          display: { ...display, args },
          version,
        },
        adapter: null,
        release: { version, dir: null },
      }
    }
    case 'node-script': {
      if (!(await (ctx.isFile ?? isFile)(launch.script))) {
        const detail = t('detect.scriptMissing', { script: launch.script })
        return { state: 'not-installed', detail, reason: { kind: 'cannot-run', why: detail } }
      }
      return {
        state: 'available',
        spec: {
          command: ctx.nodeRuntime.command,
          args: [launch.script],
          env: { ...ctx.nodeRuntime.env },
          shell: false,
          display,
        },
        adapter: null,
      }
    }
  }
}
