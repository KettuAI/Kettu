// Agent Host dispatcher for pluggable `memoryBackend` plugins:
// - Resolves `plugin:<pluginId>:<backendId>`, checks live readiness and declared layers/capabilities,
//   and activates the plugin's QuickJS script on demand via `memoryBackend:<backendId>`.
// - Invokes the 7 `memory.*` hooks with strict input/output validation and hard wall-clock deadlines
//   (1,500 ms fail-open for `memory.getSessionContext`, 5,000 ms for `memory.getStatus`, `'call'`
//   for list/CRUD).
// - Converges all transport, timeout, crash, and schema failures into structured
//   `PluginMemoryBackendAnswer` objects so a misbehaving plugin never crashes the host or blocks
//   session startup.

import { longer } from '@shared/artifacts'
import { PluginRequestError, type PluginDeadline, type PluginHookReply } from '@shared/plugin-host'
import {
  isValidPluginMemoryEntryId,
  isValidPluginMemoryScope,
  memoryBackendTrigger,
  parsePluginMemoryBackendId,
  parsePluginMemoryDelete,
  parsePluginMemoryGet,
  parsePluginMemoryList,
  parsePluginMemorySessionContext,
  parsePluginMemoryStatus,
  parsePluginMemoryWrite,
  PLUGIN_MEMORY_DEADLINES,
  PLUGIN_MEMORY_EVENTS,
  PLUGIN_MEMORY_LIMITS,
  type PluginMemoryBackendAnswer,
  type PluginMemoryBackendCall,
  type PluginMemoryBackendDecl,
  type PluginMemoryCreateRequest,
  type PluginMemoryDeleteRequest,
  type PluginMemoryDeleteResult,
  type PluginMemoryEntry,
  type PluginMemoryErrorCode,
  type PluginMemoryGetRequest,
  type PluginMemoryGetResult,
  type PluginMemoryGetSessionContextRequest,
  type PluginMemoryListRequest,
  type PluginMemoryListResult,
  type PluginMemorySessionContextResult,
  type PluginMemoryStatusResult,
  type PluginMemoryUpdateRequest,
  type PluginMemoryWriteResult,
} from '@shared/plugin-memory'
import type { InstalledMemoryBackend } from '../plugins/service'

/** Minimal plugin host client interface required by `PluginMemoryBackendDispatcher`. */
export interface MemoryBackendPluginClient {
  activate(pluginId: string, trigger: string): Promise<void>
  hookReply(
    pluginId: string,
    name: string,
    payload: unknown,
    deadline?: PluginDeadline,
  ): Promise<PluginHookReply>
}

export interface PluginMemoryBackendDispatcherTimings {
  sessionContextMs?: number
  statusMs?: number
}

export interface PluginMemoryBackendDispatcherDeps {
  client: MemoryBackendPluginClient
  /** Returns the declared `memoryBackend` and live state for `pluginId`, or null when absent. */
  memoryBackendOf(pluginId: string): InstalledMemoryBackend | null
  log(level: 'info' | 'warn', message: string): void
  timings?: PluginMemoryBackendDispatcherTimings
}

function formatListenerFailure(event: string, reply: PluginHookReply): string {
  const first = reply.errors[0]
  if (first !== undefined) {
    return first.replace(/^Error:\s*/, '').slice(0, PLUGIN_MEMORY_LIMITS.maxErrorMessageChars)
  }
  return `Plugin did not handle "${event}"`
}

function mapPluginErrorCode(error: unknown): PluginMemoryErrorCode {
  if (error instanceof PluginRequestError) {
    switch (error.code) {
      case 'timeout':
        return 'timeout'
      case 'invalid':
        return 'invalid_params'
      case 'not_declared':
        return 'not_found'
      default:
        return 'failed'
    }
  }
  return 'failed'
}

class DeadlineTimeoutError extends Error {
  constructor(event: string, ms: number) {
    super(`${event} timed out after ${ms} ms`)
    this.name = 'DeadlineTimeoutError'
  }
}

function validateDraft(
  draft: { title: string; description: string; body: string } | undefined,
): string | null {
  if (!draft || typeof draft !== 'object') return 'draft must be an object'
  if (
    typeof draft.title !== 'string' ||
    draft.title.trim().length === 0 ||
    longer(draft.title, PLUGIN_MEMORY_LIMITS.entryTitle)
  ) {
    return `draft.title must be 1..${PLUGIN_MEMORY_LIMITS.entryTitle} characters`
  }
  if (
    typeof draft.description !== 'string' ||
    longer(draft.description, PLUGIN_MEMORY_LIMITS.entryDescription)
  ) {
    return `draft.description must be 0..${PLUGIN_MEMORY_LIMITS.entryDescription} characters`
  }
  if (typeof draft.body !== 'string' || longer(draft.body, PLUGIN_MEMORY_LIMITS.entryBody)) {
    return `draft.body must be 0..${PLUGIN_MEMORY_LIMITS.entryBody} characters`
  }
  return null
}

function validateSource(
  source: { agentId: string | null; sessionId: string | null } | undefined,
): string | null {
  if (!source || typeof source !== 'object') return 'source must be an object'
  if (source.agentId !== null && typeof source.agentId !== 'string') {
    return 'source.agentId must be a string or null'
  }
  if (source.sessionId !== null && typeof source.sessionId !== 'string') {
    return 'source.sessionId must be a string or null'
  }
  return null
}

export class PluginMemoryBackendDispatcher {
  private readonly sessionContextMs: number
  private readonly statusMs: number

  constructor(private readonly deps: PluginMemoryBackendDispatcherDeps) {
    this.sessionContextMs =
      deps.timings?.sessionContextMs ?? PLUGIN_MEMORY_DEADLINES.sessionContextMs
    this.statusMs = deps.timings?.statusMs ?? PLUGIN_MEMORY_DEADLINES.statusMs
  }

  /** Invokes a memory backend hook with strict validation and hard deadlines; never throws. */
  async invoke(call: PluginMemoryBackendCall): Promise<PluginMemoryBackendAnswer> {
    const parsed = parsePluginMemoryBackendId(call.backendId)
    if (!parsed) {
      return {
        ok: false,
        code: 'invalid_params',
        message: `Invalid plugin memory backend id: ${String(call.backendId)}`,
      }
    }
    const { pluginId, backendId } = parsed
    const installed = this.deps.memoryBackendOf(pluginId)
    if (!installed || installed.decl.id !== backendId) {
      return {
        ok: false,
        code: 'not_found',
        message: `Memory backend plugin "${call.backendId}" is not installed`,
      }
    }
    if (installed.state === 'needs_setup') {
      return {
        ok: false,
        code: 'needs_setup',
        message: `Memory backend "${call.backendId}" requires setup before use`,
      }
    }
    if (installed.state === 'disabled') {
      return {
        ok: false,
        code: 'failed',
        message: `Memory backend plugin "${call.backendId}" is disabled`,
      }
    }
    if (installed.state === 'error') {
      return {
        ok: false,
        code: 'failed',
        message: `Memory backend plugin "${call.backendId}" stopped after repeated crashes`,
      }
    }

    const precheck = this.validateRequest(call, installed.decl)
    if (precheck !== null) return precheck

    const event = PLUGIN_MEMORY_EVENTS[call.action]
    const trigger = memoryBackendTrigger(backendId)
    const wallTimeoutMs = this.wallTimeoutOf(call.action)

    let reply: PluginHookReply
    try {
      reply = await this.ask(pluginId, trigger, event, call.payload, wallTimeoutMs)
    } catch (error) {
      const code: PluginMemoryErrorCode =
        error instanceof DeadlineTimeoutError ? 'timeout' : mapPluginErrorCode(error)
      const message = error instanceof Error ? error.message : String(error)
      this.deps.log('warn', `${pluginId} failed ${event}: ${code}: ${message}`)
      return { ok: false, code, message }
    }

    try {
      const validated = this.validateResponse(call, event, reply)
      return { ok: true, result: validated }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.deps.log('warn', `${pluginId} returned invalid ${event} result: ${message}`)
      return { ok: false, code: 'invalid_response', message }
    }
  }

  async getStatus(backendId: string): Promise<PluginMemoryBackendAnswer<PluginMemoryStatusResult>> {
    return (await this.invoke({
      backendId,
      action: 'getStatus',
      payload: {},
    })) as PluginMemoryBackendAnswer<PluginMemoryStatusResult>
  }

  async getSessionContext(
    backendId: string,
    payload: PluginMemoryGetSessionContextRequest,
  ): Promise<PluginMemoryBackendAnswer<PluginMemorySessionContextResult>> {
    return (await this.invoke({
      backendId,
      action: 'getSessionContext',
      payload,
    })) as PluginMemoryBackendAnswer<PluginMemorySessionContextResult>
  }

  async list(
    backendId: string,
    payload: PluginMemoryListRequest,
  ): Promise<PluginMemoryBackendAnswer<PluginMemoryListResult>> {
    return (await this.invoke({
      backendId,
      action: 'list',
      payload,
    })) as PluginMemoryBackendAnswer<PluginMemoryListResult>
  }

  async get(
    backendId: string,
    payload: PluginMemoryGetRequest,
  ): Promise<PluginMemoryBackendAnswer<PluginMemoryGetResult>> {
    return (await this.invoke({
      backendId,
      action: 'get',
      payload,
    })) as PluginMemoryBackendAnswer<PluginMemoryGetResult>
  }

  async create(
    backendId: string,
    payload: PluginMemoryCreateRequest,
  ): Promise<PluginMemoryBackendAnswer<PluginMemoryEntry>> {
    const answer = (await this.invoke({
      backendId,
      action: 'create',
      payload,
    })) as PluginMemoryBackendAnswer<PluginMemoryWriteResult>
    if (!answer.ok) return answer
    if (!answer.result.ok) {
      return { ok: false, code: answer.result.code, message: answer.result.message }
    }
    return { ok: true, result: answer.result.entry }
  }

  async update(
    backendId: string,
    payload: PluginMemoryUpdateRequest,
  ): Promise<PluginMemoryBackendAnswer<PluginMemoryEntry>> {
    const answer = (await this.invoke({
      backendId,
      action: 'update',
      payload,
    })) as PluginMemoryBackendAnswer<PluginMemoryWriteResult>
    if (!answer.ok) return answer
    if (!answer.result.ok) {
      return { ok: false, code: answer.result.code, message: answer.result.message }
    }
    return { ok: true, result: answer.result.entry }
  }

  async delete(
    backendId: string,
    payload: PluginMemoryDeleteRequest,
  ): Promise<PluginMemoryBackendAnswer<{ deleted: boolean }>> {
    const answer = (await this.invoke({
      backendId,
      action: 'delete',
      payload,
    })) as PluginMemoryBackendAnswer<PluginMemoryDeleteResult>
    if (!answer.ok) return answer
    if (!answer.result.ok) {
      return { ok: false, code: answer.result.code, message: answer.result.message }
    }
    return { ok: true, result: { deleted: answer.result.deleted } }
  }

  private wallTimeoutOf(action: PluginMemoryBackendCall['action']): number | null {
    if (action === 'getSessionContext') return this.sessionContextMs
    if (action === 'getStatus') return this.statusMs
    return null
  }

  private validateRequest(
    call: PluginMemoryBackendCall,
    decl: PluginMemoryBackendDecl,
  ): { ok: false; code: PluginMemoryErrorCode; message: string } | null {
    if (call.action === 'getStatus') return null

    if (!isValidPluginMemoryScope(call.payload.scope)) {
      return {
        ok: false,
        code: 'invalid_params',
        message: 'Invalid or non-portable memory scope',
      }
    }
    if (!decl.layers.includes(call.payload.scope.layer)) {
      return {
        ok: false,
        code: 'invalid_params',
        message: `Memory backend "${decl.id}" does not support layer "${call.payload.scope.layer}"`,
      }
    }

    switch (call.action) {
      case 'getSessionContext': {
        if (!decl.capabilities.sessionContext) {
          return {
            ok: false,
            code: 'invalid_params',
            message: `Memory backend "${decl.id}" does not support sessionContext`,
          }
        }
        const { maxBytes } = call.payload
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
          return { ok: false, code: 'invalid_params', message: 'maxBytes must be a positive int' }
        }
        return null
      }
      case 'list': {
        const { offset, limit, query } = call.payload
        if (!Number.isSafeInteger(offset) || offset < 0) {
          return { ok: false, code: 'invalid_params', message: 'offset must be >= 0' }
        }
        if (
          !Number.isSafeInteger(limit) ||
          limit < 1 ||
          limit > PLUGIN_MEMORY_LIMITS.maxListLimit
        ) {
          return {
            ok: false,
            code: 'invalid_params',
            message: `limit must be between 1 and ${PLUGIN_MEMORY_LIMITS.maxListLimit}`,
          }
        }
        if (
          query !== undefined &&
          (typeof query !== 'string' || longer(query, PLUGIN_MEMORY_LIMITS.maxQueryChars))
        ) {
          return {
            ok: false,
            code: 'invalid_params',
            message: `query must be at most ${PLUGIN_MEMORY_LIMITS.maxQueryChars} characters`,
          }
        }
        return null
      }
      case 'get': {
        if (!isValidPluginMemoryEntryId(call.payload.id)) {
          return { ok: false, code: 'invalid_params', message: 'id is not a valid memory entry id' }
        }
        return null
      }
      case 'create': {
        if (!decl.capabilities.write) {
          return {
            ok: false,
            code: 'read_only',
            message: `Memory backend "${decl.id}" does not allow creating entries`,
          }
        }
        const draftErr = validateDraft(call.payload.draft)
        if (draftErr) return { ok: false, code: 'invalid_params', message: draftErr }
        const sourceErr = validateSource(call.payload.source)
        if (sourceErr) return { ok: false, code: 'invalid_params', message: sourceErr }
        return null
      }
      case 'update': {
        if (!decl.capabilities.update) {
          return {
            ok: false,
            code: 'read_only',
            message: `Memory backend "${decl.id}" does not allow updating entries`,
          }
        }
        if (!isValidPluginMemoryEntryId(call.payload.id)) {
          return { ok: false, code: 'invalid_params', message: 'id is not a valid memory entry id' }
        }
        const draftErr = validateDraft(call.payload.draft)
        if (draftErr) return { ok: false, code: 'invalid_params', message: draftErr }
        const sourceErr = validateSource(call.payload.source)
        if (sourceErr) return { ok: false, code: 'invalid_params', message: sourceErr }
        return null
      }
      case 'delete': {
        if (!decl.capabilities.delete) {
          return {
            ok: false,
            code: 'read_only',
            message: `Memory backend "${decl.id}" does not allow deleting entries`,
          }
        }
        if (!isValidPluginMemoryEntryId(call.payload.id)) {
          return { ok: false, code: 'invalid_params', message: 'id is not a valid memory entry id' }
        }
        return null
      }
    }
  }

  private async askOnce(
    pluginId: string,
    trigger: string,
    event: string,
    payload: unknown,
  ): Promise<PluginHookReply> {
    await this.deps.client.activate(pluginId, trigger)
    try {
      return await this.deps.client.hookReply(pluginId, event, payload, 'call')
    } catch (error) {
      if (!(error instanceof PluginRequestError && error.code === 'not_active')) throw error
      await this.deps.client.activate(pluginId, trigger)
      return await this.deps.client.hookReply(pluginId, event, payload, 'call')
    }
  }

  private async ask(
    pluginId: string,
    trigger: string,
    event: string,
    payload: unknown,
    wallTimeoutMs: number | null,
  ): Promise<PluginHookReply> {
    const work = this.askOnce(pluginId, trigger, event, payload)
    if (wallTimeoutMs === null) return work
    // Prevent unhandled rejections if `work` fails after the hard deadline fires.
    work.catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new DeadlineTimeoutError(event, wallTimeoutMs))
          }, wallTimeoutMs)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private validateResponse(
    call: PluginMemoryBackendCall,
    event: string,
    reply: PluginHookReply,
  ): unknown {
    if (call.action === 'get') {
      if (reply.answers.length === 0) {
        throw new Error(formatListenerFailure(event, reply))
      }
      const found = reply.answers.find((item) => item !== null && item !== undefined) ?? null
      return parsePluginMemoryGet(found)
    }

    const answer = reply.answers.find((item) => item !== null && item !== undefined)
    if (answer === undefined) {
      throw new Error(formatListenerFailure(event, reply))
    }

    switch (call.action) {
      case 'getStatus':
        return parsePluginMemoryStatus(answer)
      case 'getSessionContext':
        return parsePluginMemorySessionContext(answer)
      case 'list':
        return parsePluginMemoryList(answer)
      case 'create':
        return parsePluginMemoryWrite(answer, 'memory.create')
      case 'update':
        return parsePluginMemoryWrite(answer, 'memory.update')
      case 'delete':
        return parsePluginMemoryDelete(answer)
    }
  }
}
