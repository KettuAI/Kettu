// The tools an agent writes a Kettu plugin with: start one in a new folder, load the folder again
// after a change, and read what the plugin's views, actions and log say.

import { lstat, mkdir, readdir, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import type { PluginViewActionResult, PluginViewResult } from '@shared/plugin-views'
import type { PluginLogEntry } from '@shared/plugin-host'
import { pluginOfCaller } from '@shared/plugin-caller'
import {
  missingSettings,
  permissionRisk,
  PLUGIN_NAME,
  pluginState,
  type InstalledKettuPlugin,
  type PluginInstallResult,
  type PluginPlan,
  type PluginSource,
} from '@shared/plugins'
import type { Caller } from '../artifacts/tools'
import type { GateAction, GateDecision } from '../permission-gates'
import { addedAccess } from '../plugins/access'
import type { ChangedItem } from '../plugins/changes'
import { MANIFEST_FILE } from '../plugins/package'

export const CREATE_PLUGIN = 'create_plugin'
export const RELOAD_PLUGIN = 'reload_plugin'
export const CHECK_PLUGIN = 'check_plugin'

const PATH_CHARS = 4_096
const ID_CHARS = 200
const TITLE_CHARS = 60
const DEFAULT_LINES = 40
const MAX_LINES = 200
/** What a view or action answered, as the agent reads it. */
const ANSWER_CHARS = 20_000

export const AUTHORING_TOOLS: Tool[] = [
  {
    name: CREATE_PLUGIN,
    title: 'Start a Kettu plugin',
    description:
      'Writes a working Kettu plugin to start from into a new or empty folder: its manifest, a ' +
      'script with a view and an action, a test, AGENTS.md with how to go on, and the types and ' +
      'test harness of this version of Kettu. In a folder that already holds a plugin it only ' +
      'writes the types and harness again. Use it when the user asks for a Kettu plugin.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          minLength: 1,
          maxLength: PATH_CHARS,
          description: "The folder, inside this session's folder; made when it does not exist.",
        },
        name: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description:
            "The plugin's name: small letters, digits and single hyphens, such as " +
            'session-digest. Without it, the name of the folder.',
        },
        title: {
          type: 'string',
          minLength: 1,
          maxLength: TITLE_CHARS,
          description: 'The name people read, such as Session digest.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: RELOAD_PLUGIN,
    title: 'Reload a plugin from its folder',
    description:
      'Loads an installed plugin again from the folder it was added from, after its files ' +
      'changed, starts its script and returns its state and what it logged. Outside Full access ' +
      "only a folder inside this session's folder. When it now asks for more, or for something " +
      'high-risk, or adds or changes a skill, command, role or workflow, the user has to agree ' +
      'first: the answer says how. ' +
      'Install the folder once with install_extension before.',
    inputSchema: {
      type: 'object',
      properties: {
        plugin: {
          type: 'string',
          minLength: 1,
          maxLength: ID_CHARS,
          description: "The plugin's id or name from list_extensions.",
        },
      },
      required: ['plugin'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: CHECK_PLUGIN,
    title: 'Check what a plugin does',
    description:
      "Returns an installed plugin's state, what it still needs and the end of its log. For a " +
      'plugin loaded from a folder, `view` also asks for what that view shows now and `action` ' +
      'runs that Search action, and the answer is what Kettu would show or why it would not. Both ' +
      'need a session that may act without asking.',
    inputSchema: {
      type: 'object',
      properties: {
        plugin: {
          type: 'string',
          minLength: 1,
          maxLength: ID_CHARS,
          description: "The plugin's id or name from list_extensions.",
        },
        view: { type: 'string', minLength: 1, maxLength: 64, description: 'A view to read.' },
        params: {
          type: 'object',
          additionalProperties: { type: 'string', maxLength: 1_000 },
          description: 'What the view is opened with.',
        },
        action: { type: 'string', minLength: 1, maxLength: 64, description: 'An action to run.' },
        lines: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_LINES,
          description: `How many of the last log lines to return (default ${DEFAULT_LINES}).`,
        },
      },
      required: ['plugin'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
]

export const AUTHORING_TOOL_NAMES: readonly string[] = AUTHORING_TOOLS.map((tool) => tool.name)

export interface PluginAuthoringDeps {
  /** Installed Kettu plugins. */
  listPlugins(): Promise<InstalledKettuPlugin[]>
  /** Pre-inspects a plugin package without writing to disk or running code. */
  inspectPlugin(source: PluginSource): Promise<PluginPlan>
  /** The skills, commands, roles and workflows an inspected plan would add or change. */
  pluginChanges(token: string): Promise<ChangedItem[]>
  /** Installs a previously inspected plugin plan token. */
  installPlugin(token: string): Promise<PluginInstallResult>
  /** Discards a pending plugin plan token (on decline, timeout, or error). */
  discardPlugin(token: string): void
  directAccess(sessionId: string): boolean
  gate?(sessionId: string, action: GateAction): GateDecision
  fullAccess(sessionId: string): boolean
  /** Starts the script of a plugin; rejects with what kept it from loading. */
  startPlugin(id: string): Promise<'started' | 'no-script' | 'no-trigger'>
  pluginLogs(id: string): PluginLogEntry[]
  pluginView(id: string, view: string, params: Record<string, string>): Promise<PluginViewResult>
  pluginAction(id: string, action: string): Promise<PluginViewActionResult>
}

/** How many new or changed items a refusal names. */
const NAMED = 5

/** What a call cannot do, in words the agent can act on. */
export class AuthoringRefusal extends Error {}

/** Whether loading a folder's plan in place of the plugin needs the user to agree again. */
export function needsConsent(
  before: Pick<InstalledKettuPlugin['contents'], 'script' | 'permissions' | 'servers' | 'native'>,
  after: Pick<InstalledKettuPlugin['contents'], 'script' | 'permissions' | 'servers' | 'native'>,
  changed: readonly ChangedItem[],
): string | null {
  const added = addedAccess(before, after)
  if (added.permissions.length > 0) return `it now asks for ${added.permissions.join(', ')}`
  if (added.script) return 'it now has a script'
  if (after.native === true) return 'it brings a native program'
  if ((after.servers ?? []).length > 0) return 'it brings MCP servers, which run programs'
  if (changed.length > 0) {
    const named = changed.slice(0, NAMED).map((item) => `the ${item.kind} ${item.name}`)
    const more = changed.length > NAMED ? ` and ${changed.length - NAMED} more` : ''
    return `it adds or changes ${named.join(', ')}${more}`
  }
  const high = after.permissions.filter((permission) => permissionRisk(permission) === 'high')
  return high.length > 0 ? `it holds ${high.join(', ')}, and its code may have changed` : null
}

export class PluginAuthoring {
  constructor(private readonly deps: PluginAuthoringDeps) {}

  async call(caller: Caller, name: string, input: unknown): Promise<CallToolResult> {
    const o = (input ?? {}) as Record<string, unknown>
    switch (name) {
      case CREATE_PLUGIN:
        return this.create(caller, o)
      case RELOAD_PLUGIN:
        return this.reload(caller, o)
      default:
        return this.check(caller, o)
    }
  }

  private async create(caller: Caller, o: Record<string, unknown>): Promise<CallToolResult> {
    if (!this.direct(caller)) {
      throw new AuthoringRefusal(
        'This session may not write files without asking, so nothing was written.',
      )
    }
    const base = caller.folder ?? caller.project
    const root = path.resolve(base, text(o, 'path', PATH_CHARS))
    await this.inside(caller, base, root)
    const found = await readdir(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [] as string[]
      throw new AuthoringRefusal(`${root} cannot be used: ${error.message}`)
    })
    const { apiFilesOf, starterFiles } = await import('../plugins/template')
    const again = found.includes(MANIFEST_FILE)
    if (!again && found.some((name) => name !== '.git' && name !== '.DS_Store')) {
      throw new AuthoringRefusal(`${root} is not empty. Give a new folder.`)
    }
    const name = o.name === undefined ? path.basename(root).toLowerCase() : text(o, 'name', 64)
    if (!again && !PLUGIN_NAME.test(name)) {
      throw new AuthoringRefusal(
        `"${name}" is no name for a plugin. Give name with small letters, digits and single ` +
          'hyphens, such as session-digest.',
      )
    }
    const title = o.title === undefined ? titled(name) : text(o, 'title', TITLE_CHARS)
    const files = [...(again ? [] : starterFiles({ name, title })), ...apiFilesOf()]
    for (const file of files) {
      const full = path.join(root, file.path)
      await noLinks(root, file.path)
      await mkdir(path.dirname(full), { recursive: true })
      await writeFile(full, file.text)
    }
    return done(
      again
        ? `${root} holds a plugin already, so its files were left alone. The types and test ` +
            'harness in node_modules/@kettuai/plugin-api are now those of this version of Kettu.'
        : `Wrote the plugin "${name}" to ${root}. Read AGENTS.md there, and the guide it links, ` +
            'before you change it. When it is ready to try, call install_extension with kind ' +
            `plugin and source ${root}, then ${CHECK_PLUGIN}; after each change, ${RELOAD_PLUGIN}.`,
      { path: root, name: again ? null : name, files: files.map((file) => file.path) },
    )
  }

  /** Only the session's own folder is written to, unless its mode lets it write anywhere. */
  private async inside(caller: Caller, base: string, root: string): Promise<void> {
    if (this.passes(caller) || (await holds(base, root))) return
    throw new AuthoringRefusal(`Give a folder inside this session's folder, ${base}.`)
  }

  private async reload(caller: Caller, o: Record<string, unknown>): Promise<CallToolResult> {
    const plugin = await this.plugin(o)
    if (!plugin.development || plugin.source.kind !== 'local') {
      throw new AuthoringRefusal(
        `${plugin.contents.title} was not added from a folder, so there is nothing to load again.`,
      )
    }
    const from = plugin.source.path
    if (!inSession(caller)) {
      throw new AuthoringRefusal(
        'Nothing was loaded: only a session can load a plugin again, and this call comes from none. ' +
          "The user can press Reload on the plugin's page.",
      )
    }
    const base = caller.folder ?? caller.project
    if (!this.deps.fullAccess(caller.sessionId) && !(await holds(base, from))) {
      throw new AuthoringRefusal(
        `Nothing was loaded: ${from} is not inside this session's folder, ${base}. Ask the user to ` +
          "press Reload on the plugin's page.",
      )
    }
    const plan = await this.deps.inspectPlugin(plugin.source).catch((error: Error) => {
      throw new AuthoringRefusal(`Nothing was loaded: ${error.message}`)
    })
    const before = this.deps.pluginLogs(plugin.id).at(-1)?.id ?? -1
    let loaded: InstalledKettuPlugin
    try {
      if (!this.passes(caller)) {
        const changed = await this.deps.pluginChanges(plan.token)
        const why = needsConsent(plugin.contents, plan.contents, changed)
        if (why || !this.direct(caller)) {
          throw new AuthoringRefusal(
            `Nothing was loaded: ${why ?? 'this session asks before it changes extensions'}, so ` +
              'the user has to agree. Call install_extension with kind plugin and source ' +
              `${from}, which asks them in a card.`,
          )
        }
      }
      loaded = await this.deps.installPlugin(plan.token)
    } catch (error) {
      this.deps.discardPlugin(plan.token)
      if (error instanceof AuthoringRefusal) throw error
      throw new AuthoringRefusal(`The plugin was not loaded again: ${(error as Error).message}`)
    }
    const start = await this.start(loaded.id)
    return this.report(loaded, {
      lead: `Loaded ${loaded.contents.title} ${loaded.contents.version ?? ''} from ${from}.`,
      start,
      logs: this.deps.pluginLogs(loaded.id).filter((entry) => entry.id > before),
    })
  }

  private async check(caller: Caller, o: Record<string, unknown>): Promise<CallToolResult> {
    const plugin = await this.plugin(o)
    const view = o.view === undefined ? null : text(o, 'view', 64)
    const action = o.action === undefined ? null : text(o, 'action', 64)
    if ((view !== null || action !== null) && !plugin.development) {
      throw new AuthoringRefusal(
        'Only a plugin loaded from a folder can be tried this way. Leave out view and action.',
      )
    }
    // Either one runs the plugin's script, with everything the plugin may do.
    if ((view !== null || action !== null) && !this.direct(caller)) {
      throw new AuthoringRefusal(
        'This call may not try a plugin’s views or actions without asking. Leave out view and action.',
      )
    }
    const lines = typeof o.lines === 'number' ? Math.min(Math.max(o.lines, 0), MAX_LINES) : null
    const answers: string[] = []
    const data: Record<string, unknown> = {}
    if (view !== null) {
      const result = await this.deps.pluginView(plugin.id, view, params(o.params))
      data.view = result
      answers.push(answered(`The view ${view}`, result, result.ok ? result.view : result.error))
    }
    if (action !== null) {
      const result = await this.deps.pluginAction(plugin.id, action)
      data.action = result
      answers.push(answered(`The action ${action}`, result, result.ok ? result : result.error))
    }
    const count = lines ?? DEFAULT_LINES
    const logs = this.deps.pluginLogs(plugin.id)
    return this.report((await this.byId(plugin.id)) ?? plugin, {
      lead: `${plugin.contents.title} ${plugin.contents.version ?? ''}`.trim(),
      answers,
      logs: count === 0 ? [] : logs.slice(-count),
      data,
    })
  }

  private report(
    plugin: InstalledKettuPlugin,
    about: {
      lead: string
      start?: string | null
      answers?: string[]
      logs: PluginLogEntry[]
      data?: Record<string, unknown>
    },
  ): CallToolResult {
    const { contents } = plugin
    const missing = missingSettings(plugin).map((setting) => setting.key)
    const state = pluginState(plugin)
    const lines = [
      about.lead,
      `State: ${state}.`,
      ...(missing.length > 0
        ? [`Empty settings it needs: ${missing.join(', ')}. The user fills them in on its page.`]
        : []),
      ...(contents.warnings.length > 0
        ? ['Left out of the manifest:', ...contents.warnings.map((warning) => `- ${warning}`)]
        : []),
      ...(about.start ? [about.start] : []),
      ...(about.answers ?? []),
      ...(about.logs.length > 0
        ? ['Log:', ...about.logs.map((entry) => `${entry.level}: ${entry.text}`)]
        : ['It logged nothing.']),
    ]
    return done(lines.join('\n'), {
      id: plugin.id,
      state,
      missing,
      permissions: contents.permissions,
      views: (contents.views ?? []).map((view) => view.id),
      actions: (contents.actions ?? []).map((action) => action.id),
      warnings: contents.warnings,
      ...about.data,
    })
  }

  /** Starts the script, so an error at its top level shows now and not when it is first used. */
  private async start(id: string): Promise<string | null> {
    try {
      const started = await this.deps.startPlugin(id)
      if (started !== 'no-trigger') return null
      return 'Its script never runs: the manifest declares nothing that starts it, such as a view, an action or an event.'
    } catch (error) {
      return `Its script does not load: ${(error as Error).message}`
    }
  }

  private passes(caller: Caller): boolean {
    return inSession(caller) && this.deps.gate?.(caller.sessionId, 'extension.install') === 'allow'
  }

  /** Whether the session may do ordinary things without a card. */
  private direct(caller: Caller): boolean {
    return this.passes(caller) || (inSession(caller) && this.deps.directAccess(caller.sessionId))
  }

  private async byId(id: string): Promise<InstalledKettuPlugin | undefined> {
    return (await this.deps.listPlugins()).find((plugin) => plugin.id === id)
  }

  private async plugin(o: Record<string, unknown>): Promise<InstalledKettuPlugin> {
    const wanted = text(o, 'plugin', ID_CHARS)
    const plugins = await this.deps.listPlugins()
    const exact = plugins.find((plugin) => plugin.id === wanted)
    if (exact) return exact
    const named = plugins.filter((plugin) => plugin.contents.name === wanted)
    // The one being written is meant when an installed one has the same name.
    const found = named.find((plugin) => plugin.development) ?? named[0]
    if (!found) throw new AuthoringRefusal(`No plugin "${wanted}" is installed.`)
    return found
  }
}

/**
 * Whether an agent's session calls. A plugin and a client outside Kettu call without one, so there
 * is no mode, folder or thread that could let them change a plugin or run it.
 */
function inSession(caller: Caller): boolean {
  return caller.external === undefined && pluginOfCaller(caller.sessionId) === null
}

/** Whether `target` is `base` or in it, where both really are. */
async function holds(base: string, target: string): Promise<boolean> {
  const root = base === '' ? null : await realpath(base).catch(() => null)
  if (root === null) return false
  // Past a link, `..` leads elsewhere for the system than in the path as it is written.
  for (const written of new Set([target, path.resolve(target)])) {
    const from = path.relative(root, await closest(written))
    if (from === '..' || from.startsWith(`..${path.sep}`) || path.isAbsolute(from)) return false
  }
  return true
}

/** Where a path really is; for one that does not exist yet, the closest folder that does. */
async function closest(target: string): Promise<string> {
  for (let at = target; ; at = path.dirname(at)) {
    const real = await realpath(at).catch(() => null)
    if (real !== null || path.dirname(at) === at) return real ?? at
  }
}

/** Refuses a path that would write through a link, so nothing lands outside the folder. */
async function noLinks(root: string, relative: string): Promise<void> {
  let at = root
  for (const part of relative.split('/')) {
    at = path.join(at, part)
    const info = await lstat(at).catch(() => null)
    if (info === null) return
    if (info.isSymbolicLink()) {
      throw new AuthoringRefusal(`${at} is a link, so nothing was written through it.`)
    }
  }
}

function titled(name: string): string {
  const words = name.replace(/[-.]+/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

function text(o: Record<string, unknown>, key: string, max: number): string {
  const value = o[key]
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    throw new AuthoringRefusal(`${key} must be a text of 1 to ${max} characters.`)
  }
  return value.trim()
}

function params(value: unknown): Record<string, string> {
  if (value === undefined) return {}
  const entries = typeof value === 'object' && value !== null ? Object.entries(value) : null
  if (entries === null || entries.some(([, item]) => typeof item !== 'string')) {
    throw new AuthoringRefusal('params must be an object of texts.')
  }
  return Object.fromEntries(entries) as Record<string, string>
}

function answered(what: string, result: { ok: boolean }, value: unknown): string {
  const json = JSON.stringify(value, null, 2)
  const cut = json.length > ANSWER_CHARS ? `${json.slice(0, ANSWER_CHARS)}\n… (cut)` : json
  return `${what} ${result.ok ? 'answered' : 'failed'}:\n${cut}`
}

function done(message: string, data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: message }], structuredContent: { message, ...data } }
}
