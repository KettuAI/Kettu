// The memory tools of the artifacts service: an agent reads and writes Kettu's memory, which the
// thread shows with Undo when the backing layer supports reverse operations. Global memory writes
// save directly in interactive user sessions (outside read-only/plan mode) and propose a
// confirmation card in read-only/plan, delegated, background, or external sessions; external Bot
// sessions also propose Bot memory writes for confirmation.

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import type { AgentId } from '@shared/agents'
import {
  isMemoryEntryId,
  MEMORY_BODY_CHARS,
  MEMORY_DESCRIPTION_CHARS,
  MEMORY_ENTRIES_PER_LAYER,
  MEMORY_PROPOSALS_WAITING,
  MEMORY_TITLE_CHARS,
  type MemoryAction,
  type MemoryDraft,
  type MemoryEntry,
  type MemoryLayer,
  type MemoryScope,
} from '@shared/memory'
import { PLUGIN_MEMORY_ENTRY_ID } from '@shared/plugin-memory'
import type { Caller } from '../artifacts/tools'
import type { MemoryListPage } from './driver'
import { MemoryError } from './errors'
import type { MemoryService } from './service'

export const LIST_MEMORIES_TOOL = 'list_memories'
export const READ_MEMORY_TOOL = 'read_memory'
export const REMEMBER_TOOL = 'remember'
export const UPDATE_MEMORY_TOOL = 'update_memory'
export const FORGET_MEMORY_TOOL = 'forget_memory'

/** Every memory tool, for the agents that allow them without asking. */
export const MEMORY_TOOL_NAMES = [
  LIST_MEMORIES_TOOL,
  READ_MEMORY_TOOL,
  REMEMBER_TOOL,
  UPDATE_MEMORY_TOOL,
  FORGET_MEMORY_TOOL,
] as const

/**
 * Tools that only operate on existing entries: omitted from eager loading when the session starts
 * with an empty builtin index and loaded lazily on demand; `remember` stays eagerly loaded.
 */
export const ENTRY_MEMORY_TOOLS: ReadonlySet<string> = new Set([
  READ_MEMORY_TOOL,
  UPDATE_MEMORY_TOOL,
  FORGET_MEMORY_TOOL,
])

/** Entries per layer in one `list_memories` call: a page fits any harness's tool output. */
export const LIST_PAGE = 100
/** The longest query `list_memories` takes. */
const QUERY_CHARS = 200

export function isMemoryToolName(name: string): boolean {
  return (MEMORY_TOOL_NAMES as readonly string[]).includes(name)
}

const LAYER = {
  type: 'string',
  enum: ['project', 'bot', 'global'],
  description:
    "project: this project's memory. bot: this Bot's memory. global: user memory for all projects.",
}
const BOT_ONLY_LAYER = {
  type: 'string',
  enum: ['bot'],
  description: "bot: this Bot's memory (global and project memory are turned off).",
}
const ID = {
  type: 'string',
  pattern: PLUGIN_MEMORY_ENTRY_ID.source,
  maxLength: 128,
  description: 'The entry id, as the index or list_memories shows it in brackets.',
}
const TITLE = {
  type: 'string',
  minLength: 1,
  maxLength: MEMORY_TITLE_CHARS,
  description: 'A short name for the fact.',
}
const DESCRIPTION = {
  type: 'string',
  maxLength: MEMORY_DESCRIPTION_CHARS,
  description: "One line, the entry's line in the index: enough to tell when it matters.",
}
const BODY = {
  type: 'string',
  maxLength: MEMORY_BODY_CHARS,
  description: 'The fact in Markdown, with why it holds and how to apply it.',
}

// Claude Code and agy 1.5.26+ defer MCP tools behind lazy discovery; the memory text names these,
// so an agent calls them without their schema unless they are marked alwaysLoad from the start.
const LISTED = { 'anthropic/alwaysLoad': true, 'antigravity/alwaysLoad': true }

export const MEMORY_TOOLS: Tool[] = [
  {
    name: LIST_MEMORIES_TOOL,
    title: 'List memories',
    description:
      "Lists or searches entries of Kettu's memory with their ids and when each was last updated, " +
      `${LIST_PAGE} per layer at a time: pass query for keyword matching or semantic recall ` +
      '(when supported by the layer backend), inspect entries omitted from the session index, or ' +
      'page through a full layer.',
    inputSchema: {
      type: 'object',
      properties: {
        layer: { ...LAYER, description: 'One layer; active layers when left out.' },
        query: {
          type: 'string',
          maxLength: QUERY_CHARS,
          description:
            'Keyword filter or semantic search query (depending on the layer backend); lists all ' +
            'entries when left out.',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Where the page starts, as the previous page says; 0 when left out.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: READ_MEMORY_TOOL,
    title: 'Read a memory',
    description:
      "Reads an entry of Kettu's memory in full by layer (the heading it is listed under) and id " +
      '(the text in brackets before its line); there is no slug or name argument.',
    inputSchema: {
      type: 'object',
      properties: { layer: LAYER, id: ID },
      required: ['layer', 'id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: LISTED,
  },
  {
    name: REMEMBER_TOOL,
    title: 'Remember',
    description:
      "Saves one fact that will help a later session, by the rules with Kettu's memory index; " +
      'never secrets or work logs. Saved at once with Undo in interactive sessions (when ' +
      'supported by the backend), or proposed when approval is required.',
    inputSchema: {
      type: 'object',
      properties: {
        layer: { ...LAYER, default: 'project' },
        title: TITLE,
        description: DESCRIPTION,
        body: BODY,
      },
      required: ['title', 'description', 'body'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: LISTED,
  },
  {
    name: UPDATE_MEMORY_TOOL,
    title: 'Update a memory',
    description:
      "Changes an entry of Kettu's memory about the same fact: give only changed fields. Saved " +
      'with Undo (when supported by the backend), or proposed when approval is required.',
    inputSchema: {
      type: 'object',
      properties: { layer: LAYER, id: ID, title: TITLE, description: DESCRIPTION, body: BODY },
      required: ['layer', 'id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: LISTED,
  },
  {
    name: FORGET_MEMORY_TOOL,
    title: 'Forget a memory',
    description:
      "Removes a stale or duplicate entry of Kettu's memory. Removed with Undo (when supported " +
      'by the backend), or proposed when approval is required.',
    inputSchema: {
      type: 'object',
      properties: { layer: LAYER, id: ID },
      required: ['layer', 'id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: LISTED,
  },
]

const BOT_ONLY_MEMORY_TOOLS: Tool[] = MEMORY_TOOLS.map((tool) => {
  const properties = (tool.inputSchema as { properties?: Record<string, Record<string, unknown>> })
    .properties
  if (!properties?.layer) return tool
  const nextLayer =
    tool.name === REMEMBER_TOOL
      ? { ...BOT_ONLY_LAYER, default: 'bot' }
      : tool.name === LIST_MEMORIES_TOOL
        ? { ...BOT_ONLY_LAYER, description: "This Bot's memory; optional (defaults to bot)." }
        : BOT_ONLY_LAYER
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: { ...properties, layer: nextLayer },
    },
  }
})

/**
 * Returns the MCP tool declarations matching the active memory mode: full 3-layer schemas when
 * global/project memory is enabled, or `layer: "bot"`-scoped schemas in Bot-only mode.
 */
export function memoryToolsFor(options: { globalProject: boolean; bot: boolean }): Tool[] {
  if (!options.globalProject && !options.bot) return []
  return options.globalProject ? MEMORY_TOOLS : BOT_ONLY_MEMORY_TOOLS
}

export interface MemoryToolsDeps {
  service: MemoryService
  /** The project of the caller's session, null for a session without one. */
  projectOf(caller: Caller): string | null
  /** Returns the owning Bot ID when the caller runs in a Bot main or work session. */
  botOf?(caller: Caller): string | null
  /** When true (e.g. external IM, GitHub, or Routine trigger), bot memory writes require user confirmation. */
  requiresConfirmation?(caller: Caller): boolean
  /**
   * When true (interactive owner-direct session outside read-only/plan mode), global memory writes
   * apply immediately with inline Undo instead of proposing a confirmation card.
   */
  directGlobal?(caller: Caller): boolean
  /** A direct memory write happened: the host adds the thread row (with Undo when non-null). */
  written(
    sessionId: string,
    write: {
      layer: MemoryLayer
      action: MemoryAction
      memoryId: string
      title: string
      undo: string | null
    },
  ): void
  /**
   * A global or external bot memory write is proposed: the host adds the card, unless the session
   * has no thread (`closed`) or enough proposals already wait in it (`full`).
   */
  proposed(
    sessionId: string,
    proposal: {
      layer?: 'global' | 'bot'
      action: MemoryAction
      memoryId: string | null
      title: string
      draft: MemoryDraft | null
    },
  ): 'added' | 'closed' | 'full'
  agentOf(sessionId: string): AgentId | null
}

type Args = Record<string, unknown>

const ALLOWED: Record<string, readonly string[]> = {
  [LIST_MEMORIES_TOOL]: ['layer', 'query', 'offset'],
  [READ_MEMORY_TOOL]: ['layer', 'id'],
  [REMEMBER_TOOL]: ['layer', 'title', 'description', 'body'],
  [UPDATE_MEMORY_TOOL]: ['layer', 'id', 'title', 'description', 'body'],
  [FORGET_MEMORY_TOOL]: ['layer', 'id'],
}

function invalid(message: string): MemoryError {
  return new MemoryError('invalid', message)
}

function args(name: string, input: unknown): Args {
  if (input === undefined) return {}
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw invalid('The arguments must be an object.')
  }
  const unknown = Object.keys(input).find((key) => !ALLOWED[name]!.includes(key))
  if (unknown !== undefined) throw invalid(`Unknown argument ${unknown}.`)
  return input as Args
}

function layerOf(o: Args, fallback: MemoryLayer | null): MemoryLayer | null {
  if (o.layer === undefined || o.layer === null) return fallback
  if (o.layer !== 'project' && o.layer !== 'bot' && o.layer !== 'global') {
    throw invalid('layer must be project, bot or global.')
  }
  return o.layer
}

function idOf(o: Args): string {
  if (!isMemoryEntryId(o.id)) {
    throw invalid(`id must be an entry id as ${LIST_MEMORIES_TOOL} shows it, such as run-tests.`)
  }
  return o.id
}

function field(o: Args, key: string, required: boolean): string | undefined {
  const value = o[key]
  if ((value === undefined || value === null) && !required) return undefined
  if (typeof value !== 'string') throw invalid(`${key} must be a string.`)
  return value
}

function day(at: number): string {
  return new Date(at).toISOString().slice(0, 10)
}

function offsetOf(o: Args): number {
  if (o.offset === undefined || o.offset === null) return 0
  if (typeof o.offset !== 'number' || !Number.isInteger(o.offset) || o.offset < 0) {
    throw invalid('offset must be a whole number, 0 or more.')
  }
  return o.offset
}

/** Trimmed query string; undefined when absent or blank. */
function queryOf(o: Args): string | undefined {
  if (o.query === undefined || o.query === null) return undefined
  if (typeof o.query !== 'string') throw invalid('query must be a string.')
  if (o.query.length > QUERY_CHARS) {
    throw invalid(`query must be at most ${QUERY_CHARS} characters.`)
  }
  const trimmed = o.query.trim()
  return trimmed === '' ? undefined : trimmed
}

function formatPage(
  heading: string,
  layer: MemoryLayer,
  page: MemoryListPage,
  offset: number,
  rawQuery: string | undefined,
): string[] {
  const queryLabel = rawQuery === undefined ? null : JSON.stringify(rawQuery)
  const modeTag = page.mode === 'semantic' ? ' (semantic search)' : ''
  if (page.items.length === 0) {
    if (offset === 0) {
      if (queryLabel === null) return [heading, '(none yet)']
      return [heading, `(no entries matching ${queryLabel}${modeTag})`]
    }
    const what = queryLabel === null ? 'entries' : `entries matching ${queryLabel}`
    if (page.total !== undefined) {
      return [heading, `(it holds ${page.total} ${what}, all before offset ${offset})`]
    }
    return [heading, `(no ${what} at offset ${offset})`]
  }

  const totalText = page.total !== undefined ? ` of ${page.total}` : ''
  const range =
    `entries ${offset + 1} to ${offset + page.items.length}${totalText}` +
    (queryLabel === null ? '' : ` matching ${queryLabel}`) +
    modeTag
  const lines = [
    `${heading.replace(/:$/, '')}, ${range}:`,
    ...page.items.map((entry) => {
      const text = entry.description === '' ? entry.title : `${entry.title}: ${entry.description}`
      const ro = entry.readOnly ? ' [read-only]' : ''
      return `- [${entry.id}] ${text}${ro} (updated ${day(entry.updatedAt)})`
    }),
  ]
  const next = offset + page.items.length
  if (page.hasMore) {
    const moreLabel =
      page.total !== undefined && page.total > next ? `${page.total - next} more` : 'more'
    lines.push(
      `(${moreLabel}; ${LIST_MEMORIES_TOOL} with layer ${layer}` +
        (queryLabel === null ? '' : `, query ${queryLabel}`) +
        ` and offset ${next} shows the next page)`,
    )
  }
  return lines
}

function done(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] }
}

const PROPOSED =
  'nothing is saved unless they accept. Carry on with your task; do not propose it again.'

/** Why a new entry was refused for a full layer, and how the agent makes room. */
function full(layer: MemoryLayer, proposes: boolean): MemoryError {
  const through = !proposes
    ? 'forget the entries that are wrong, out of date or covered by another, merge entries on ' +
      `the same fact into one with ${UPDATE_MEMORY_TOOL} and ${FORGET_MEMORY_TOOL}, and ` +
      'tighten the rest'
    : 'propose forgetting the entries that no longer hold and merging those on the same fact; ' +
      `the user decides each, and at most ${MEMORY_PROPOSALS_WAITING} proposals wait at once`
  return new MemoryError(
    'full',
    `This memory holds ${MEMORY_ENTRIES_PER_LAYER} entries, its limit, so nothing was saved. Go ` +
      'through all of it now, even if this fact fits an existing entry: read every page of ' +
      `${LIST_MEMORIES_TOOL} with layer ${layer} before changing anything, then ${through}. ` +
      'Read an entry in full only when its line does not tell. Aim to free about a tenth of ' +
      'the limit so the next saves do not hit it again, but never forget an entry that still ' +
      'holds just to get there; then save the fact. Never rewrite an unrelated entry to make ' +
      'room.',
  )
}

/** A new entry's write, whose refusal for a full layer tells the agent how to make room. */
async function withRoom<T>(layer: MemoryLayer, proposes: boolean, write: Promise<T>): Promise<T> {
  try {
    return await write
  } catch (error) {
    if (error instanceof MemoryError && error.code === 'full') throw full(layer, proposes)
    throw error
  }
}

const NO_PROJECT =
  'This session has no project, so it has no project memory. Use global memory only for things ' +
  'about the user that hold in every project.'

export class MemoryTools {
  constructor(private readonly deps: MemoryToolsDeps) {}

  private botMemoryEnabled(): boolean {
    const service = this.deps.service
    return service.botEnabled ?? service.enabled
  }

  /** Serves a call; a refusal becomes a tool error whose text says why. */
  async call(caller: Caller, name: string, input: unknown): Promise<CallToolResult> {
    if (!isMemoryToolName(name)) throw new Error(`Unknown tool ${name}`)
    try {
      const service = this.deps.service
      const botId = caller.external ? null : (this.deps.botOf?.(caller) ?? null)
      const globalProjectOn = service.enabled
      const botOn = botId !== null && this.botMemoryEnabled()
      if (!globalProjectOn && !botOn) {
        throw new MemoryError(
          'off',
          "Kettu's memory is turned off. Do not use the memory tools in this session.",
        )
      }
      const o = args(name, input)
      switch (name) {
        case LIST_MEMORIES_TOOL:
          return await this.list(caller, layerOf(o, null), queryOf(o), offsetOf(o))
        case READ_MEMORY_TOOL:
          return await this.read(caller, layerOf(o, null), idOf(o))
        case REMEMBER_TOOL: {
          const defaultLayer: MemoryLayer =
            botOn && (!globalProjectOn || this.deps.projectOf(caller) === null) ? 'bot' : 'project'
          return await this.remember(caller, layerOf(o, defaultLayer)!, {
            title: field(o, 'title', true)!,
            description: field(o, 'description', true)!,
            body: field(o, 'body', true)!,
          })
        }
        case UPDATE_MEMORY_TOOL:
          return await this.update(caller, layerOf(o, null), idOf(o), {
            title: field(o, 'title', false),
            description: field(o, 'description', false),
            body: field(o, 'body', false),
          })
        default:
          return await this.forget(caller, layerOf(o, null), idOf(o))
      }
    } catch (error) {
      if (!(error instanceof MemoryError)) throw error
      return {
        content: [{ type: 'text', text: error.english }],
        structuredContent: {
          code: error.code,
          ...(error.pluginCode ? { pluginCode: error.pluginCode } : {}),
          message: error.english,
        },
        isError: true,
      }
    }
  }

  private assertLayerEnabled(caller: Caller, layer: MemoryLayer): void {
    const service = this.deps.service
    const botEnabled = this.botMemoryEnabled()
    const hasBot = !caller.external && Boolean(this.deps.botOf?.(caller))
    if (layer === 'bot') {
      if (!botEnabled) {
        throw new MemoryError(
          'off',
          service.enabled
            ? 'Bot memory is turned off. Use project or global memory instead.'
            : "Kettu's memory is turned off. Do not use the memory tools in this session.",
        )
      }
      return
    }
    if (!service.enabled) {
      throw new MemoryError(
        'off',
        hasBot && botEnabled
          ? 'Global and project memory are turned off; only layer "bot" is enabled in this session.'
          : "Kettu's memory is turned off. Do not use the memory tools in this session.",
      )
    }
  }

  /** The scope of a layer for the caller: its project, its Bot, or global memory. */
  private scope(caller: Caller, layer: MemoryLayer | null): MemoryScope {
    if (layer === null) throw invalid('layer must be project, bot or global.')
    this.assertLayerEnabled(caller, layer)
    if (layer === 'global') return { layer: 'global' }
    if (layer === 'bot') {
      const botId = caller.external ? null : (this.deps.botOf?.(caller) ?? null)
      if (botId === null) {
        throw invalid('This session does not belong to a Bot, so it has no bot memory.')
      }
      return { layer: 'bot', botId }
    }
    const project = this.deps.projectOf(caller)
    if (project === null) throw invalid(NO_PROJECT)
    return { layer: 'project', project }
  }

  private async listLayer(
    heading: string,
    scope: MemoryScope,
    query: string | undefined,
    offset: number,
    explicitLayer: boolean,
  ): Promise<string[]> {
    try {
      const page = await this.deps.service.listPage(scope, {
        ...(query !== undefined ? { query } : {}),
        offset,
        limit: LIST_PAGE,
      })
      return formatPage(heading, scope.layer, page, offset, query)
    } catch (error) {
      if (!explicitLayer && error instanceof MemoryError && error.code === 'unavailable') {
        return [heading, `(unavailable: ${error.english})`]
      }
      throw error
    }
  }

  private async list(
    caller: Caller,
    layer: MemoryLayer | null,
    query: string | undefined,
    offset: number,
  ): Promise<CallToolResult> {
    if (layer !== null) this.assertLayerEnabled(caller, layer)
    const service = this.deps.service
    const project = this.deps.projectOf(caller)
    const botId = caller.external ? null : (this.deps.botOf?.(caller) ?? null)
    if (layer === 'project' && project === null) throw invalid(NO_PROJECT)
    if (layer === 'bot' && botId === null) {
      throw invalid('This session does not belong to a Bot, so it has no bot memory.')
    }
    const explicit = layer !== null
    const lines: string[] = []
    if (service.enabled && (layer === null || layer === 'project') && project !== null) {
      lines.push(
        ...(await this.listLayer(
          'Project memory:',
          { layer: 'project', project },
          query,
          offset,
          explicit,
        )),
      )
    }
    if (this.botMemoryEnabled() && (layer === null || layer === 'bot') && botId !== null) {
      lines.push(
        ...(await this.listLayer('Bot memory:', { layer: 'bot', botId }, query, offset, explicit)),
      )
    }
    if (service.enabled && (layer === null || layer === 'global')) {
      lines.push(
        ...(await this.listLayer(
          'Global memory (about the user):',
          { layer: 'global' },
          query,
          offset,
          explicit,
        )),
      )
    }
    return done(lines.join('\n'))
  }

  private async existing(scope: MemoryScope, id: string): Promise<MemoryEntry> {
    const entry = await this.deps.service.get(scope, id)
    if (entry) return entry
    throw new MemoryError(
      'not_found',
      `No ${scope.layer} memory entry has the id ${id}. ${LIST_MEMORIES_TOOL} shows the ids.`,
    )
  }

  private async read(
    caller: Caller,
    layer: MemoryLayer | null,
    id: string,
  ): Promise<CallToolResult> {
    const entry = await this.existing(this.scope(caller, layer), id)
    const by = entry.source.agentId ?? 'the user'
    const lines = [entry.title]
    if (entry.description !== '') lines.push(entry.description)
    const ro = entry.readOnly ? ' (read-only)' : ''
    lines.push(`Updated ${day(entry.updatedAt)} by ${by}.${ro}`)
    if (entry.externalUrl) lines.push(`External URL: ${entry.externalUrl}`)
    lines.push('', entry.body)
    return done(lines.join('\n'))
  }

  private by(caller: Caller) {
    if (caller.external?.transport === 'plugin') {
      return { agentId: null, sessionId: caller.external.starterId }
    }
    return { agentId: this.deps.agentOf(caller.sessionId), sessionId: caller.sessionId }
  }

  private propose(
    caller: Caller,
    proposal: {
      layer?: 'global' | 'bot'
      action: MemoryAction
      memoryId: string | null
      title: string
      draft: MemoryDraft | null
    },
  ): CallToolResult {
    if (caller.external) {
      throw new MemoryError(
        'invalid',
        'Writing to global memory requires confirmation in a Kettu session. Use layer "project" instead.',
      )
    }
    const outcome = this.deps.proposed(caller.sessionId, proposal)
    if (outcome === 'closed') {
      throw new MemoryError('not_found', 'This session is not open, so it cannot propose a write.')
    }
    if (outcome === 'full') {
      throw new MemoryError(
        'full',
        `${MEMORY_PROPOSALS_WAITING} proposals already wait for the user in this session. Propose ` +
          'more only after they answer.',
      )
    }
    const targetLayer = proposal.layer ?? 'global'
    return done(
      `Proposed to the user for ${targetLayer} memory. They decide in the thread; ${PROPOSED}`,
    )
  }

  /** Whether writes to `layer` must wait for a user confirmation proposal card. */
  private mustPropose(caller: Caller, layer: MemoryLayer): boolean {
    if (layer === 'global') {
      const outside = caller.external !== undefined && caller.external.transport !== 'plugin'
      return outside || !this.deps.directGlobal?.(caller)
    }
    if (layer === 'bot') return Boolean(this.deps.requiresConfirmation?.(caller))
    return false
  }

  private async remember(
    caller: Caller,
    layer: MemoryLayer,
    draft: MemoryDraft,
  ): Promise<CallToolResult> {
    const scope = this.scope(caller, layer)
    const proposes = this.mustPropose(caller, scope.layer)
    if (proposes && (scope.layer === 'global' || scope.layer === 'bot')) {
      const checked = await withRoom(scope.layer, true, this.deps.service.check(scope, null, draft))
      return this.propose(caller, {
        ...(scope.layer === 'bot' ? { layer: 'bot' } : {}),
        action: 'remember',
        memoryId: null,
        title: checked.title,
        draft: checked,
      })
    }
    const { entry, undo } = await withRoom(
      scope.layer,
      false,
      this.deps.service.save(scope, null, draft, this.by(caller)),
    )
    this.deps.written(caller.sessionId, {
      layer: scope.layer,
      action: 'remember',
      memoryId: entry.id,
      title: entry.title,
      undo,
    })
    return done(
      undo !== null
        ? `Saved to ${scope.layer} memory as ${entry.id}. The user can undo it from the thread.`
        : `Saved to ${scope.layer} memory as ${entry.id}.`,
    )
  }

  private async update(
    caller: Caller,
    layer: MemoryLayer | null,
    id: string,
    change: Partial<MemoryDraft>,
  ): Promise<CallToolResult> {
    if (
      change.title === undefined &&
      change.description === undefined &&
      change.body === undefined
    ) {
      throw invalid('Give at least one of title, description and body.')
    }
    const scope = this.scope(caller, layer)
    const entry = await this.existing(scope, id)
    const draft: MemoryDraft = {
      title: change.title ?? entry.title,
      description: change.description ?? entry.description,
      body: change.body ?? entry.body,
    }
    if (
      this.mustPropose(caller, scope.layer) &&
      (scope.layer === 'global' || scope.layer === 'bot')
    ) {
      const checked = await this.deps.service.check(scope, id, draft)
      return this.propose(caller, {
        ...(scope.layer === 'bot' ? { layer: 'bot' } : {}),
        action: 'update',
        memoryId: id,
        title: checked.title,
        draft: checked,
      })
    }
    const saved = await this.deps.service.save(scope, id, draft, this.by(caller))
    this.deps.written(caller.sessionId, {
      layer: scope.layer,
      action: 'update',
      memoryId: id,
      title: saved.entry.title,
      undo: saved.undo,
    })
    return done(
      saved.undo !== null
        ? `Updated ${id} in ${scope.layer} memory. The user can undo it from the thread.`
        : `Updated ${id} in ${scope.layer} memory.`,
    )
  }

  private async forget(
    caller: Caller,
    layer: MemoryLayer | null,
    id: string,
  ): Promise<CallToolResult> {
    const scope = this.scope(caller, layer)
    if (
      this.mustPropose(caller, scope.layer) &&
      (scope.layer === 'global' || scope.layer === 'bot')
    ) {
      const entry = await this.deps.service.checkDelete(scope, id)
      return this.propose(caller, {
        ...(scope.layer === 'bot' ? { layer: 'bot' } : {}),
        action: 'forget',
        memoryId: id,
        title: entry.title,
        draft: null,
      })
    }
    const { undo, title } = await this.deps.service.remove(scope, id, this.by(caller))
    this.deps.written(caller.sessionId, {
      layer: scope.layer,
      action: 'forget',
      memoryId: id,
      title,
      undo,
    })
    return done(
      undo !== null
        ? `Removed ${id} from ${scope.layer} memory. The user can undo it${caller.external ? '' : ' from the thread'}.`
        : `Removed ${id} from ${scope.layer} memory.`,
    )
  }
}
