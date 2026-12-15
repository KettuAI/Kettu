// MemoryBackendDriver adapter delegating to `PluginMemoryBackendDispatcher` for a specific
// installed `memoryBackend` plugin. Converts host scopes into portable `PluginMemoryScope` objects
// (never leaking local filesystem paths) and maps plugin error codes to `MemoryError`.

import { isAgentId } from '@shared/agents'
import type { MemoryDraft, MemoryEntry, MemorySource } from '@shared/memory'
import {
  PLUGIN_MEMORY_LIMITS,
  type PluginMemoryBackendDecl,
  type PluginMemoryEntry,
  type PluginMemoryErrorCode,
  type PluginMemoryScope,
  type PluginMemoryStatusResult,
} from '@shared/plugin-memory'
import type { PluginMemoryBackendDispatcher } from '../plugin-runtime/memory-backend'
import type {
  MemoryBackendDriver,
  MemoryDriverScope,
  MemoryListOptions,
  MemoryListPage,
  MemorySessionContext,
} from './driver'
import { MemoryError, type MemoryErrorCode } from './errors'

function toPluginScope(scope: MemoryDriverScope): PluginMemoryScope {
  if (scope.layer === 'global') return { layer: 'global' }
  if (scope.layer === 'project') {
    if (!scope.project) throw new MemoryError('invalid', 'Missing project scope.')
    return {
      layer: 'project',
      projectKey: scope.project.key,
      projectName: scope.project.name,
    }
  }
  if (!scope.bot) throw new MemoryError('invalid', 'Missing bot scope.')
  return {
    layer: 'bot',
    botId: scope.bot.id,
    botName: scope.bot.name,
  }
}

function toMemoryEntry(entry: PluginMemoryEntry): MemoryEntry {
  const rawAgent = entry.source?.agentId ?? null
  return {
    id: entry.id,
    title: entry.title,
    description: entry.description,
    body: entry.body,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    source: {
      agentId: rawAgent && isAgentId(rawAgent) ? rawAgent : null,
      sessionId: entry.source?.sessionId ?? null,
    },
    ...(entry.readOnly !== undefined ? { readOnly: entry.readOnly } : {}),
    ...(entry.externalUrl !== undefined ? { externalUrl: entry.externalUrl } : {}),
  }
}

export function mapPluginErrorToMemoryError(
  code: PluginMemoryErrorCode,
  message: string,
): MemoryError {
  const mapped: MemoryErrorCode =
    code === 'read_only'
      ? 'read_only'
      : code === 'not_found'
        ? 'not_found'
        : code === 'duplicate'
          ? 'conflict'
          : code === 'quota_exceeded'
            ? 'full'
            : code === 'invalid_params'
              ? 'invalid'
              : 'unavailable'
  return new MemoryError(mapped, message, code)
}

export class PluginMemoryDriver implements MemoryBackendDriver {
  readonly isBuiltin = false

  constructor(
    readonly id: string,
    readonly decl: PluginMemoryBackendDecl,
    private readonly dispatcher: Pick<
      PluginMemoryBackendDispatcher,
      'getStatus' | 'getSessionContext' | 'list' | 'get' | 'create' | 'update' | 'delete'
    >,
  ) {}

  get capabilities() {
    return this.decl.capabilities
  }

  async list(scope: MemoryDriverScope, options?: MemoryListOptions): Promise<MemoryListPage> {
    const offset = options?.offset ?? 0
    const limit = Math.min(
      Math.max(1, options?.limit ?? PLUGIN_MEMORY_LIMITS.maxListLimit),
      PLUGIN_MEMORY_LIMITS.maxListLimit,
    )
    const answer = await this.dispatcher.list(this.id, {
      scope: toPluginScope(scope),
      ...(options?.query ? { query: options.query } : {}),
      offset,
      limit,
    })
    if (!answer.ok) throw mapPluginErrorToMemoryError(answer.code, answer.message)
    return {
      items: answer.result.items.map(toMemoryEntry),
      hasMore: answer.result.hasMore,
      ...(answer.result.total !== undefined ? { total: answer.result.total } : {}),
      ...(answer.result.mode !== undefined ? { mode: answer.result.mode } : {}),
    }
  }

  async get(scope: MemoryDriverScope, id: string): Promise<MemoryEntry | null> {
    const answer = await this.dispatcher.get(this.id, {
      scope: toPluginScope(scope),
      id,
    })
    if (!answer.ok) throw mapPluginErrorToMemoryError(answer.code, answer.message)
    return answer.result === null ? null : toMemoryEntry(answer.result)
  }

  async create(
    scope: MemoryDriverScope,
    draft: MemoryDraft,
    source: MemorySource,
  ): Promise<MemoryEntry> {
    if (!this.decl.capabilities.write) {
      throw new MemoryError(
        'read_only',
        `Memory backend "${this.decl.id}" is read-only and does not support creating entries.`,
        'read_only',
      )
    }
    const answer = await this.dispatcher.create(this.id, {
      scope: toPluginScope(scope),
      draft,
      source: { agentId: source.agentId, sessionId: source.sessionId },
    })
    if (!answer.ok) throw mapPluginErrorToMemoryError(answer.code, answer.message)
    return toMemoryEntry(answer.result)
  }

  async update(
    scope: MemoryDriverScope,
    id: string,
    draft: MemoryDraft,
    source: MemorySource,
  ): Promise<MemoryEntry> {
    if (!this.decl.capabilities.update) {
      throw new MemoryError(
        'read_only',
        `Memory backend "${this.decl.id}" does not support updating entries.`,
        'read_only',
      )
    }
    const answer = await this.dispatcher.update(this.id, {
      scope: toPluginScope(scope),
      id,
      draft,
      source: { agentId: source.agentId, sessionId: source.sessionId },
    })
    if (!answer.ok) throw mapPluginErrorToMemoryError(answer.code, answer.message)
    return toMemoryEntry(answer.result)
  }

  async delete(scope: MemoryDriverScope, id: string): Promise<boolean> {
    if (!this.decl.capabilities.delete) {
      throw new MemoryError(
        'read_only',
        `Memory backend "${this.decl.id}" does not support deleting entries.`,
        'read_only',
      )
    }
    const answer = await this.dispatcher.delete(this.id, {
      scope: toPluginScope(scope),
      id,
    })
    if (!answer.ok) throw mapPluginErrorToMemoryError(answer.code, answer.message)
    return answer.result.deleted
  }

  async getSessionContext(
    scope: MemoryDriverScope,
    maxBytes: number,
  ): Promise<MemorySessionContext> {
    if (!this.decl.capabilities.sessionContext) {
      return { kind: 'entries', entries: [] }
    }
    const answer = await this.dispatcher.getSessionContext(this.id, {
      scope: toPluginScope(scope),
      maxBytes,
      ...(scope.project ? { projectName: scope.project.name } : {}),
    })
    if (!answer.ok) throw mapPluginErrorToMemoryError(answer.code, answer.message)
    return answer.result
  }

  async getStatus(): Promise<PluginMemoryStatusResult> {
    const answer = await this.dispatcher.getStatus(this.id)
    if (!answer.ok) throw mapPluginErrorToMemoryError(answer.code, answer.message)
    return answer.result
  }
}
