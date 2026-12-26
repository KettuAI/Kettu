// Kettu's in-session Generative Interactive UI (`render_ui`) MCP tool.
// Allows an agent to render or update declarative interactive UI cards inline inside the session
// thread, either in passive exploration mode or blocking confirmation mode.

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { CONTROL_WAIT_MS } from '@shared/control'
import {
  buildGenUiFallbackMarkdown,
  GENUI_INTERACTIONS,
  GENUI_LIMITS,
  GENUI_MODES,
  validateGenUiHeight,
  validateGenUiHtml,
  validateGenUiSpec,
  validateGenUiState,
  type GenUiInteraction,
  type GenUiMode,
  type GenUiSpec,
  type GenUiState,
  type GenUiStatus,
  type GenUiSubmission,
} from '@shared/genui'
import type { Caller } from '../artifacts/tools'

export const RENDER_UI_TOOL = 'render_ui'
export const GENUI_TOOL_NAMES = [RENDER_UI_TOOL]

/** How long a blocking GenUI card waits for the user before auto-dismissing. */
export const GENUI_WAIT_MS = 10 * 60_000

const ID_CHARS = 128

export const GENUI_TOOLS: Tool[] = [
  {
    name: RENDER_UI_TOOL,
    title: 'Render interactive UI in session',
    description:
      'Renders or updates an inline interactive UI card in this session (mode "spec" for native ' +
      'configurators/tables/charts/forms, or mode "html" for sandboxed custom SVG/Canvas micro-apps). ' +
      'Omit id to create; pass id to update or continue waiting. Read guide topic genui before first use.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: ID_CHARS },
        mode: { type: 'string', enum: [...GENUI_MODES] },
        title: { type: 'string', minLength: 1, maxLength: GENUI_LIMITS.maxTitleChars },
        interaction: { type: 'string', enum: [...GENUI_INTERACTIONS] },
        spec: { type: 'object' },
        html: { type: 'string' },
        height: { type: 'number' },
        state: { type: 'object' },
        patchState: { type: 'object' },
        status: { type: 'string', enum: ['active', 'waiting', 'submitted', 'dismissed'] },
        fallbackMarkdown: { type: 'string', maxLength: 16_384 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
]

const NAMES = new Set(GENUI_TOOL_NAMES)

export function isGenUiToolName(name: string): boolean {
  return NAMES.has(name)
}

export interface GenUiCreateRequest {
  mode: GenUiMode
  title: string
  interaction: GenUiInteraction
  spec?: GenUiSpec
  html?: string
  height?: number
  state: GenUiState
  fallbackMarkdown: string
}

export interface GenUiUpdateRequest {
  mode?: GenUiMode
  title?: string
  interaction?: GenUiInteraction
  spec?: GenUiSpec
  html?: string
  height?: number
  patchState?: GenUiState
  status?: Extract<GenUiStatus, 'active' | 'waiting' | 'submitted' | 'dismissed'>
  fallbackMarkdown?: string
}

export type GenUiAnswer =
  | { kind: 'submitted'; submission: GenUiSubmission }
  | { kind: 'dismissed' }
  | { kind: 'expired' }
  | { kind: 'ended' }

export interface GenUiCreateResult {
  entryId: string
  status: GenUiStatus
  /** Present only for `blocking` cards. */
  answer?: Promise<GenUiAnswer>
}

export interface GenUiUpdateResult {
  entryId: string
  status: GenUiStatus
  state: GenUiState
  /** Present when the update puts the card into `waiting` mode. */
  answer?: Promise<GenUiAnswer>
}

export interface GenUiToolsDeps {
  create(sessionId: string, request: GenUiCreateRequest): GenUiCreateResult | null
  update(sessionId: string, entryId: string, request: GenUiUpdateRequest): GenUiUpdateResult | null
  /** Maximum time a single MCP call blocks before returning `waiting`; defaults to `CONTROL_WAIT_MS`. */
  callWaitMs?: number
}

interface PendingJob {
  entryId: string
  title: string
  result: Promise<CallToolResult>
}

class Refusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'Refusal'
  }
}

/**
 * A frame with an address of its own, looked for outside the quotes of its other attributes. The
 * card's policy loads none, so it would show as an empty box.
 */
const FRAME_WITH_ADDRESS =
  /<(?:iframe|frame|embed)\b(?:[^<>"']|"[^"]*"|'[^']*'){0,400}?\ssrc\s*=(?!\s*["']?\s*about:)/i

function checkHtml(input: unknown): string {
  const check = validateGenUiHtml(input)
  if (!check.ok) throw new Refusal(`Invalid html: ${check.error}`)
  if (FRAME_WITH_ADDRESS.test(check.value)) {
    throw new Refusal(
      'Invalid html: a frame with a src stays empty, as the card is offline. Draw it with ' +
        'HTML/SVG/Canvas, or give the user the address as a link in your reply.',
    )
  }
  return check.value
}

function reply(text: string, data: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text }],
    structuredContent: { ok: true, message: text, ...data },
  }
}

function failed(message: string): CallToolResult {
  return {
    content: [{ type: 'text', text: message }],
    structuredContent: { ok: false, error: message },
    isError: true,
  }
}

const ALLOWED_KEYS = new Set([
  'id',
  'mode',
  'title',
  'interaction',
  'spec',
  'html',
  'height',
  'state',
  'patchState',
  'status',
  'fallbackMarkdown',
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const MAX_SUBMITTED_TEXT_CHARS = 32 * 1024

function boundedJson(value: unknown): string {
  let json: string
  try {
    json = JSON.stringify(value) ?? 'null'
  } catch {
    json = String(value)
  }
  return json.length > MAX_SUBMITTED_TEXT_CHARS
    ? `${json.slice(0, MAX_SUBMITTED_TEXT_CHARS)}... (truncated)`
    : json
}

function formatAnswerResult(entryId: string, answer: GenUiAnswer): CallToolResult {
  if (answer.kind === 'submitted') {
    const { action, state, payload, summary, submittedAt } = answer.submission
    const base = summary
      ? `The user submitted GenUI card ${entryId} (action: ${action}): ${summary}`
      : `The user submitted GenUI card ${entryId} (action: ${action}).`
    const details: string[] = []
    if (Object.keys(state).length > 0) details.push(`state: ${boundedJson(state)}`)
    if (payload !== undefined) details.push(`payload: ${boundedJson(payload)}`)
    const text = details.length > 0 ? `${base}\n${details.join('\n')}` : base
    return reply(text, {
      id: entryId,
      status: 'submitted',
      action,
      state,
      ...(payload !== undefined ? { payload } : {}),
      ...(summary !== undefined ? { summary } : {}),
      submittedAt,
    })
  }
  const reason = answer.kind
  const text =
    reason === 'dismissed'
      ? `The user dismissed GenUI card ${entryId}. Do not show the same card again unless asked.`
      : reason === 'expired'
        ? `GenUI card ${entryId} timed out after 10 minutes without a user submission.`
        : `The turn ended before the user submitted GenUI card ${entryId}.`
  return reply(text, { id: entryId, status: 'dismissed', reason })
}

function stillWaitingResult(job: PendingJob): CallToolResult {
  return reply(
    `The user has not submitted "${job.title}" (${job.entryId}) yet. Call render_ui again with ` +
      `{"id": "${job.entryId}"} to continue waiting on the same card without creating a second one.`,
    { id: job.entryId, status: 'waiting', waiting: true },
  )
}

export class GenUiTools {
  private readonly jobs = new Map<string, Map<string, PendingJob>>()

  constructor(private readonly deps: GenUiToolsDeps) {}

  /** Clears tracked blocking jobs once a session's turn finishes. */
  turnEnded(sessionId: string): void {
    this.jobs.delete(sessionId)
  }

  async call(caller: Caller, name: string, input: unknown): Promise<CallToolResult> {
    if (name !== RENDER_UI_TOOL) return failed(`Unknown tool ${name}.`)
    try {
      return await this.runRenderUi(caller, input)
    } catch (error) {
      if (error instanceof Refusal) return failed(error.message)
      throw error
    }
  }

  private async runRenderUi(caller: Caller, input: unknown): Promise<CallToolResult> {
    if (!isPlainObject(input)) throw new Refusal('The arguments must be an object.')
    for (const key of Object.keys(input)) {
      if (!ALLOWED_KEYS.has(key)) throw new Refusal(`Unknown argument "${key}".`)
    }

    const id = input.id
    if (id !== undefined) {
      if (typeof id !== 'string' || id.trim() === '' || id.length > ID_CHARS) {
        throw new Refusal(`id must be a non-empty string of at most ${ID_CHARS} characters.`)
      }
      return this.handleUpdate(caller.sessionId, id, input)
    }

    return this.handleCreate(caller.sessionId, input)
  }

  private async handleCreate(
    sessionId: string,
    input: Record<string, unknown>,
  ): Promise<CallToolResult> {
    if (typeof input.title !== 'string' || input.title.trim() === '') {
      throw new Refusal('title is required when creating a new GenUI card.')
    }
    const title = input.title.trim()
    if (title.length > GENUI_LIMITS.maxTitleChars) {
      throw new Refusal(`title must be at most ${GENUI_LIMITS.maxTitleChars} characters.`)
    }
    if (input.patchState !== undefined) {
      throw new Refusal('patchState can only be used when updating an existing card with id.')
    }
    if (input.status !== undefined) {
      throw new Refusal('status cannot be set when creating a new card; use interaction instead.')
    }

    const interactionRaw = input.interaction ?? 'passive'
    if (interactionRaw !== 'passive' && interactionRaw !== 'blocking') {
      throw new Refusal('interaction must be "passive" or "blocking".')
    }

    const modeRaw =
      input.mode ?? (input.html !== undefined && input.spec === undefined ? 'html' : 'spec')
    if (modeRaw !== 'spec' && modeRaw !== 'html') {
      throw new Refusal('mode must be "spec" or "html".')
    }

    let spec: GenUiSpec | undefined
    let html: string | undefined
    let height: number | undefined

    if (modeRaw === 'spec') {
      const specCheck = validateGenUiSpec(input.spec)
      if (!specCheck.ok) throw new Refusal(`Invalid spec: ${specCheck.error}`)
      spec = specCheck.value
    } else {
      html = checkHtml(input.html)
      const heightCheck = validateGenUiHeight(input.height)
      if (!heightCheck.ok) throw new Refusal(`Invalid height: ${heightCheck.error}`)
      height = heightCheck.value
    }

    const stateCheck =
      input.state === undefined
        ? ({ ok: true, value: {} } as const)
        : validateGenUiState(input.state)
    if (!stateCheck.ok) throw new Refusal(`Invalid state: ${stateCheck.error}`)

    let fallbackMarkdown: string
    if (input.fallbackMarkdown !== undefined) {
      if (typeof input.fallbackMarkdown !== 'string' || input.fallbackMarkdown.length > 16_384) {
        throw new Refusal('fallbackMarkdown must be a string of at most 16384 characters.')
      }
      fallbackMarkdown = input.fallbackMarkdown
    } else {
      fallbackMarkdown = buildGenUiFallbackMarkdown(title, spec, stateCheck.value)
    }

    const created = this.deps.create(sessionId, {
      mode: modeRaw,
      title,
      interaction: interactionRaw,
      ...(spec ? { spec } : {}),
      ...(html ? { html } : {}),
      ...(height !== undefined ? { height } : {}),
      state: stateCheck.value,
      fallbackMarkdown,
    })
    if (!created) {
      throw new Refusal('This session is not open, so no GenUI card can be rendered.')
    }

    if (interactionRaw === 'blocking' && created.answer) {
      return this.trackAndFollow(sessionId, created.entryId, title, created.answer)
    }

    return reply(
      `Rendered interactive GenUI card "${title}" (${created.entryId}, mode: ${modeRaw}). ` +
        'The user can interact with it locally and click submit to send a follow-up.',
      {
        id: created.entryId,
        mode: modeRaw,
        status: created.status,
        interaction: interactionRaw,
      },
    )
  }

  private async handleUpdate(
    sessionId: string,
    entryId: string,
    input: Record<string, unknown>,
  ): Promise<CallToolResult> {
    const hasMutatingField =
      input.mode !== undefined ||
      input.title !== undefined ||
      input.interaction !== undefined ||
      input.spec !== undefined ||
      input.html !== undefined ||
      input.height !== undefined ||
      input.state !== undefined ||
      input.patchState !== undefined ||
      input.status !== undefined ||
      input.fallbackMarkdown !== undefined

    // Resume waiting on an existing blocking card when called with just `{ id }`.
    if (!hasMutatingField) {
      const existing = this.jobs.get(sessionId)?.get(entryId)
      if (existing) return this.follow(sessionId, existing)
      throw new Refusal(
        `GenUI card ${entryId} is not currently waiting. Provide spec, html, patchState, title, or status to update it.`,
      )
    }

    const update: GenUiUpdateRequest = {}
    if (input.mode !== undefined) {
      if (input.mode !== 'spec' && input.mode !== 'html') {
        throw new Refusal('mode must be "spec" or "html".')
      }
      update.mode = input.mode
    }
    if (input.title !== undefined) {
      if (
        typeof input.title !== 'string' ||
        input.title.trim() === '' ||
        input.title.trim().length > GENUI_LIMITS.maxTitleChars
      ) {
        throw new Refusal(
          `title must be a non-empty string of at most ${GENUI_LIMITS.maxTitleChars} characters.`,
        )
      }
      update.title = input.title.trim()
    }
    if (input.interaction !== undefined) {
      if (input.interaction !== 'passive' && input.interaction !== 'blocking') {
        throw new Refusal('interaction must be "passive" or "blocking".')
      }
      update.interaction = input.interaction
    }
    if (input.spec !== undefined) {
      const specCheck = validateGenUiSpec(input.spec)
      if (!specCheck.ok) throw new Refusal(`Invalid spec: ${specCheck.error}`)
      update.spec = specCheck.value
    }
    if (input.html !== undefined) {
      update.html = checkHtml(input.html)
    }
    if (input.height !== undefined) {
      const heightCheck = validateGenUiHeight(input.height)
      if (!heightCheck.ok) throw new Refusal(`Invalid height: ${heightCheck.error}`)
      if (heightCheck.value !== undefined) update.height = heightCheck.value
    }
    const rawPatch = input.patchState ?? input.state
    if (rawPatch !== undefined) {
      const stateCheck = validateGenUiState(rawPatch)
      if (!stateCheck.ok) throw new Refusal(`Invalid patchState: ${stateCheck.error}`)
      update.patchState = stateCheck.value
    }
    if (input.status !== undefined) {
      if (
        input.status !== 'active' &&
        input.status !== 'waiting' &&
        input.status !== 'submitted' &&
        input.status !== 'dismissed'
      ) {
        throw new Refusal('status must be one of active, waiting, submitted, or dismissed.')
      }
      update.status = input.status
    }
    if (input.fallbackMarkdown !== undefined) {
      if (typeof input.fallbackMarkdown !== 'string' || input.fallbackMarkdown.length > 16_384) {
        throw new Refusal('fallbackMarkdown must be a string of at most 16384 characters.')
      }
      update.fallbackMarkdown = input.fallbackMarkdown
    }

    const updated = this.deps.update(sessionId, entryId, update)
    if (!updated) {
      throw new Refusal(`No GenUI card with id ${entryId} exists in this session.`)
    }

    if (updated.answer) {
      return this.trackAndFollow(
        sessionId,
        updated.entryId,
        update.title ?? updated.entryId,
        updated.answer,
      )
    }

    return reply(`Updated GenUI card ${updated.entryId} (status: ${updated.status}).`, {
      id: updated.entryId,
      status: updated.status,
      state: updated.state,
      updated: true,
    })
  }

  private trackAndFollow(
    sessionId: string,
    entryId: string,
    title: string,
    answer: Promise<GenUiAnswer>,
  ): Promise<CallToolResult> {
    const job: PendingJob = {
      entryId,
      title,
      result: answer.then((outcome) => formatAnswerResult(entryId, outcome)),
    }
    job.result.catch(() => {})
    let sessionJobs = this.jobs.get(sessionId)
    if (!sessionJobs) {
      sessionJobs = new Map()
      this.jobs.set(sessionId, sessionJobs)
    }
    sessionJobs.set(entryId, job)
    return this.follow(sessionId, job)
  }

  private async follow(sessionId: string, job: PendingJob): Promise<CallToolResult> {
    const waitMs = this.deps.callWaitMs ?? CONTROL_WAIT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), Math.max(0, waitMs))
    })
    try {
      const result = await Promise.race([job.result, late])
      if (result === null) return stillWaitingResult(job)
      this.clearJob(sessionId, job.entryId)
      return result
    } finally {
      clearTimeout(timer)
    }
  }

  private clearJob(sessionId: string, entryId: string): void {
    const map = this.jobs.get(sessionId)
    if (!map) return
    map.delete(entryId)
    if (map.size === 0) this.jobs.delete(sessionId)
  }
}
