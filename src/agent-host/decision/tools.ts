// Kettu's visual decision (`request_decision`) MCP tool.
// Lets an agent ask the user to choose between 2-4 visual options (artifact canvas frames, project
// images, or sandboxed HTML previews), either non-blocking (default) or blocking up to 10 minutes.

import { createHash } from 'node:crypto'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { CONTROL_WAIT_MS } from '@shared/control'
import {
  buildDecisionFallbackMarkdown,
  DECISION_COMPARE_MODES,
  DECISION_LIMITS,
  DECISION_WAIT_MS,
  decisionOptionHeading,
  validateDecisionCompare,
  validateDecisionContext,
  validateDecisionOptionsInput,
  validateDecisionTitle,
  type DecisionAnswer,
  type DecisionCompareMode,
  type DecisionOption,
  type DecisionOptionInput,
  type DecisionStatus,
} from '@shared/decision'
import type { Platform } from '@shared/platform'
import type { DecisionFallbackImage } from '@shared/thread'
import { readSource, SourceError } from '../artifacts/sources'
import type { Caller } from '../artifacts/tools'
import type { StoredBlob } from '../threads/model'

export const REQUEST_DECISION_TOOL = 'request_decision'
export const DECISION_TOOL_NAMES = [REQUEST_DECISION_TOOL]

export { DECISION_WAIT_MS }

export const DECISION_TOOLS: Tool[] = [
  {
    name: REQUEST_DECISION_TOOL,
    title: 'Ask the user to pick between visual options',
    description:
      'Posts a visual decision card with 2-4 options (each with an artifact canvas frame, a ' +
      'project image, or sandboxed HTML preview) so the user can compare and pick in the thread ' +
      'or Overview inbox. Returns immediately by default; Kettu sends the answer back to this ' +
      'session. Pass id to post a new version (version +1) or id with withdraw: true to withdraw.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          minLength: 1,
          maxLength: DECISION_LIMITS.maxIdChars,
          description: 'Existing decision card id when posting a new version or withdrawing.',
        },
        withdraw: {
          type: 'boolean',
          description: 'Set true with id to withdraw an unanswered decision card.',
        },
        title: {
          type: 'string',
          minLength: 1,
          maxLength: DECISION_LIMITS.maxTitleChars,
          description: 'One-line question for the user.',
        },
        context: {
          type: 'string',
          minLength: 1,
          maxLength: DECISION_LIMITS.maxContextChars,
          description: 'Markdown explaining why to choose and what happens after.',
        },
        options: {
          type: 'array',
          minItems: DECISION_LIMITS.minOptions,
          maxItems: DECISION_LIMITS.maxOptions,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', minLength: 1, maxLength: DECISION_LIMITS.maxOptionIdChars },
              label: { type: 'string', minLength: 1, maxLength: DECISION_LIMITS.maxLabelChars },
              summary: {
                type: 'string',
                minLength: 1,
                maxLength: DECISION_LIMITS.maxSummaryChars,
                description: 'One-line trade-off.',
              },
              then: {
                type: 'string',
                minLength: 1,
                maxLength: DECISION_LIMITS.maxThenChars,
                description: 'What you will do next if the user picks this option.',
              },
              recommended: { type: 'boolean' },
              role: { type: 'string', enum: ['current'] },
              preview: {
                type: 'object',
                description:
                  'Exactly one of { artifact, frame } (preferred), { image } (project file path), or { html }.',
                properties: {
                  artifact: { type: 'string', minLength: 1 },
                  frame: { type: 'string', minLength: 1 },
                  image: { type: 'string', minLength: 1 },
                  html: { type: 'string', minLength: 1 },
                },
                additionalProperties: false,
              },
            },
            required: ['id', 'label', 'summary', 'then', 'preview'],
            additionalProperties: false,
          },
        },
        compare: {
          type: 'string',
          enum: [...DECISION_COMPARE_MODES],
          description: 'Default compare mode: swipe (2 options default), side (3-4 default), flip.',
        },
        wait: {
          type: 'boolean',
          description:
            'Default false (returns waiting immediately). Set true to block up to 10 minutes.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
]

const NAMES = new Set(DECISION_TOOL_NAMES)

export function isDecisionToolName(name: string): boolean {
  return NAMES.has(name)
}

export interface DecisionRenderedPng {
  bytes: Uint8Array
  width?: number
  height?: number
}

export interface DecisionCreateRequest {
  title: string
  context: string
  options: DecisionOption[]
  compare: DecisionCompareMode
  blocking: boolean
  fallbackMarkdown: string
  fallbackImages: DecisionFallbackImage[]
  blobs: StoredBlob[]
}

export interface DecisionUpdateRequest {
  title?: string
  context?: string
  options: DecisionOption[]
  compare: DecisionCompareMode
  blocking: boolean
  fallbackMarkdown: string
  fallbackImages: DecisionFallbackImage[]
  blobs: StoredBlob[]
}

export type DecisionWaitOutcome =
  | { kind: 'answered'; answer: DecisionAnswer; optionThen?: string }
  | { kind: 'withdrawn' }
  | { kind: 'expired' }
  | { kind: 'ended' }

export interface DecisionCreateResult {
  entryId: string
  version: number
  status: DecisionStatus
  answer?: Promise<DecisionWaitOutcome>
}

export interface DecisionUpdateResult {
  entryId: string
  version: number
  status: DecisionStatus
  answer?: Promise<DecisionWaitOutcome>
}

export interface DecisionToolsDeps {
  platform?: Platform
  resolveArtifactFrame(
    sessionId: string,
    projectPath: string,
    artifactId: string,
    frame: string,
  ): Promise<{ version: number; width?: number; height?: number } | { error: string }>
  renderPreviewPng?(
    target:
      | { kind: 'html'; html: string; width: number; height: number }
      | { kind: 'artifact'; artifactId: string; version: number; frame: string },
  ): Promise<DecisionRenderedPng | null>
  create(sessionId: string, req: DecisionCreateRequest): DecisionCreateResult | null
  update(
    sessionId: string,
    entryId: string,
    req: DecisionUpdateRequest,
  ): DecisionUpdateResult | null
  withdraw(sessionId: string, entryId: string): { entryId: string; status: 'withdrawn' } | null
  existingTitleAndContext?(
    sessionId: string,
    entryId: string,
  ): { title: string; context: string } | null
  callWaitMs?: number
}

interface PendingJob {
  entryId: string
  version: number
  title: string
  result: Promise<CallToolResult>
}

class Refusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'Refusal'
  }
}

const ALLOWED_KEYS = new Set(['id', 'withdraw', 'title', 'context', 'options', 'compare', 'wait'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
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

/** Detects common image MIME types from magic bytes (or SVG markup) without external dependencies. */
export function detectImageMime(bytes: Uint8Array, filePath: string): string | null {
  if (bytes.byteLength >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      return 'image/png'
    }
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return 'image/gif'
  }
  if (filePath.toLowerCase().endsWith('.svg')) {
    const head = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 512)))
      .toString('utf8')
      .trimStart()
    if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
      return 'image/svg+xml'
    }
  }
  return null
}

/** Extracts natural width and height from PNG, JPEG, or GIF headers when available. */
export function probeImageSize(
  bytes: Uint8Array,
  mimeType: string,
): { width: number; height: number } | null {
  if (mimeType === 'image/png' && bytes.byteLength >= 24) {
    const width = ((bytes[16]! << 24) | (bytes[17]! << 16) | (bytes[18]! << 8) | bytes[19]!) >>> 0
    const height = ((bytes[20]! << 24) | (bytes[21]! << 16) | (bytes[22]! << 8) | bytes[23]!) >>> 0
    if (width > 0 && height > 0) return { width, height }
  }
  if (mimeType === 'image/gif' && bytes.byteLength >= 10) {
    const width = bytes[6]! | (bytes[7]! << 8)
    const height = bytes[8]! | (bytes[9]! << 8)
    if (width > 0 && height > 0) return { width, height }
  }
  if (mimeType === 'image/jpeg' && bytes.byteLength >= 4) {
    let offset = 2
    while (offset + 3 < bytes.byteLength) {
      while (offset < bytes.byteLength && bytes[offset] !== 0xff) offset++
      while (offset < bytes.byteLength && bytes[offset] === 0xff) offset++
      if (offset >= bytes.byteLength) break
      const marker = bytes[offset++]!
      if (
        marker === 0xd8 ||
        marker === 0xd9 ||
        marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd7)
      ) {
        continue
      }
      if (marker === 0xda || offset + 1 >= bytes.byteLength) break
      const len = (bytes[offset]! << 8) | bytes[offset + 1]!
      if (len < 2 || offset + len > bytes.byteLength) break
      const isSof =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (isSof && len >= 9) {
        const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!
        const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!
        if (width > 0 && height > 0) return { width, height }
        break
      }
      offset += len
    }
  }
  return null
}

function formatOutcomeResult(
  entryId: string,
  version: number,
  outcome: DecisionWaitOutcome,
): CallToolResult {
  if (outcome.kind === 'answered') {
    const { answer, optionThen } = outcome
    const noteText = answer.note?.trim() ? `\nUser note: ${answer.note.trim()}` : ''
    if (answer.kind === 'pick') {
      const thenText = optionThen ? `\nNext step: ${optionThen}` : ''
      const label = answer.optionLabel ?? answer.optionId ?? ''
      return reply(
        `The user picked option "${answer.optionId}" (${label}) on decision ${entryId} (v${version}).${thenText}${noteText}`,
        {
          id: entryId,
          version,
          status: 'answered',
          answer: answer.kind,
          optionId: answer.optionId,
          optionLabel: answer.optionLabel,
          ...(optionThen ? { then: optionThen } : {}),
          ...(answer.note ? { note: answer.note } : {}),
          answeredAt: answer.answeredAt,
        },
      )
    }
    if (answer.kind === 'revise') {
      return reply(
        `The user asked for another version of decision ${entryId} (v${version}).${noteText}\n` +
          `Revise the options and call request_decision with id "${entryId}" to post v${version + 1}.`,
        {
          id: entryId,
          version,
          status: 'answered',
          answer: 'revise',
          ...(answer.note ? { note: answer.note } : {}),
          answeredAt: answer.answeredAt,
        },
      )
    }
    return reply(
      `The user picked none of the options on decision ${entryId} (v${version}).${noteText}`,
      {
        id: entryId,
        version,
        status: 'answered',
        answer: 'none',
        ...(answer.note ? { note: answer.note } : {}),
        answeredAt: answer.answeredAt,
      },
    )
  }
  if (outcome.kind === 'withdrawn') {
    return reply(`Decision ${entryId} was withdrawn before the user answered.`, {
      id: entryId,
      version,
      status: 'withdrawn',
      reason: 'withdrawn',
    })
  }
  const text =
    outcome.kind === 'expired'
      ? `Decision ${entryId} was not answered within 10 minutes.`
      : `The turn ended before the user answered decision ${entryId}.`
  return reply(text, {
    id: entryId,
    version,
    status: 'expired',
    reason: outcome.kind,
  })
}

function stillWaitingResult(job: PendingJob): CallToolResult {
  return reply(
    `The user has not answered "${job.title}" (${job.entryId}) yet. Call request_decision again ` +
      `with {"id": "${job.entryId}"} to continue waiting without posting a duplicate card.`,
    { id: job.entryId, version: job.version, status: 'waiting', waiting: true },
  )
}

export class DecisionTools {
  private readonly jobs = new Map<string, Map<string, PendingJob>>()

  constructor(private readonly deps: DecisionToolsDeps) {}

  /** Clears tracked blocking jobs once a session's turn finishes. */
  turnEnded(sessionId: string): void {
    this.jobs.delete(sessionId)
  }

  async call(caller: Caller, name: string, input: unknown): Promise<CallToolResult> {
    if (name !== REQUEST_DECISION_TOOL) return failed(`Unknown tool ${name}.`)
    try {
      return await this.run(caller, input)
    } catch (error) {
      if (error instanceof Refusal) return failed(error.message)
      throw error
    }
  }

  private async run(caller: Caller, input: unknown): Promise<CallToolResult> {
    if (!isPlainObject(input)) throw new Refusal('The arguments must be an object.')
    for (const key of Object.keys(input)) {
      if (!ALLOWED_KEYS.has(key)) throw new Refusal(`Unknown argument "${key}".`)
    }

    const rawId = input.id
    let entryId: string | undefined
    if (rawId !== undefined) {
      if (
        typeof rawId !== 'string' ||
        rawId.trim() === '' ||
        rawId.length > DECISION_LIMITS.maxIdChars
      ) {
        throw new Refusal(
          `id must be a non-empty string of at most ${DECISION_LIMITS.maxIdChars} characters.`,
        )
      }
      entryId = rawId.trim()
    }

    if (input.withdraw !== undefined) {
      if (typeof input.withdraw !== 'boolean') {
        throw new Refusal('withdraw must be a boolean.')
      }
      if (input.withdraw) {
        if (!entryId) throw new Refusal('id is required when withdraw is true.')
        if (
          input.title !== undefined ||
          input.context !== undefined ||
          input.options !== undefined ||
          input.compare !== undefined ||
          input.wait !== undefined
        ) {
          throw new Refusal(
            'withdraw cannot be combined with title, context, options, compare, or wait.',
          )
        }
        const withdrawn = this.deps.withdraw(caller.sessionId, entryId)
        if (!withdrawn) {
          throw new Refusal(`No decision card with id "${entryId}" exists in this session.`)
        }
        this.clearJob(caller.sessionId, entryId)
        return reply(`Withdrew decision card ${entryId}.`, {
          id: withdrawn.entryId,
          status: withdrawn.status,
        })
      }
    }

    let wait = false
    if (input.wait !== undefined) {
      if (typeof input.wait !== 'boolean') throw new Refusal('wait must be a boolean.')
      wait = input.wait
    }

    // Calling `{ id }` alone resumes waiting on a blocking card.
    if (
      entryId !== undefined &&
      input.title === undefined &&
      input.context === undefined &&
      input.options === undefined &&
      input.compare === undefined
    ) {
      const existing = this.jobs.get(caller.sessionId)?.get(entryId)
      if (existing) return this.follow(caller.sessionId, existing)
      throw new Refusal(
        `Decision card "${entryId}" is not currently blocking. Provide options to post a new version, or withdraw: true to withdraw it.`,
      )
    }

    const optionsCheck = validateDecisionOptionsInput(input.options)
    if (!optionsCheck.ok) throw new Refusal(optionsCheck.error)
    const optionInputs = optionsCheck.value

    const compareCheck = validateDecisionCompare(input.compare, optionInputs.length)
    if (!compareCheck.ok) throw new Refusal(compareCheck.error)
    const compare = compareCheck.value

    let title: string
    let context: string
    if (entryId !== undefined) {
      const prior = this.deps.existingTitleAndContext?.(caller.sessionId, entryId)
      if (!prior) {
        throw new Refusal(`No decision card with id "${entryId}" exists in this session.`)
      }
      if (input.title !== undefined) {
        const titleCheck = validateDecisionTitle(input.title)
        if (!titleCheck.ok) throw new Refusal(titleCheck.error)
        title = titleCheck.value
      } else {
        title = prior.title
      }
      if (input.context !== undefined) {
        const contextCheck = validateDecisionContext(input.context)
        if (!contextCheck.ok) throw new Refusal(contextCheck.error)
        context = contextCheck.value
      } else {
        context = prior.context
      }
    } else {
      const titleCheck = validateDecisionTitle(input.title)
      if (!titleCheck.ok) throw new Refusal(titleCheck.error)
      title = titleCheck.value

      const contextCheck = validateDecisionContext(input.context)
      if (!contextCheck.ok) throw new Refusal(contextCheck.error)
      context = contextCheck.value
    }

    const resolved = await this.resolveOptions(caller, optionInputs)
    const fallbackMarkdown = buildDecisionFallbackMarkdown(title, context, resolved.options)

    if (entryId !== undefined) {
      const updated = this.deps.update(caller.sessionId, entryId, {
        title,
        context,
        options: resolved.options,
        compare,
        blocking: wait,
        fallbackMarkdown,
        fallbackImages: resolved.fallbackImages,
        blobs: resolved.blobs,
      })
      if (!updated) {
        throw new Refusal(`No decision card with id "${entryId}" exists in this session.`)
      }
      if (wait && updated.answer) {
        return this.trackAndFollow(
          caller.sessionId,
          updated.entryId,
          updated.version,
          title,
          updated.answer,
        )
      }
      return reply(
        `Posted version v${updated.version} of decision "${title}" (${updated.entryId}). ` +
          'The card is waiting for the user; Kettu will send their choice back to this session.',
        { id: updated.entryId, version: updated.version, status: 'waiting' },
      )
    }

    const created = this.deps.create(caller.sessionId, {
      title,
      context,
      options: resolved.options,
      compare,
      blocking: wait,
      fallbackMarkdown,
      fallbackImages: resolved.fallbackImages,
      blobs: resolved.blobs,
    })
    if (!created) {
      throw new Refusal('This session is not open, so no decision card can be posted.')
    }
    if (wait && created.answer) {
      return this.trackAndFollow(
        caller.sessionId,
        created.entryId,
        created.version,
        title,
        created.answer,
      )
    }
    return reply(
      `Posted decision "${title}" (${created.entryId}). ` +
        'The user will pick an option and Kettu will send their answer back to this session. ' +
        'You can end your turn now or continue with work that does not depend on this choice.',
      { id: created.entryId, version: created.version, status: 'waiting' },
    )
  }

  private async resolveOptions(
    caller: Caller,
    inputs: readonly DecisionOptionInput[],
  ): Promise<{
    options: DecisionOption[]
    fallbackImages: DecisionFallbackImage[]
    blobs: StoredBlob[]
  }> {
    const blobMap = new Map<string, StoredBlob>()
    const addBlob = (mime: string, data: Uint8Array): string => {
      const hash = sha256(data)
      if (!blobMap.has(hash)) blobMap.set(hash, { hash, mime, data })
      return hash
    }

    const dir = caller.folder ?? caller.project
    const options: DecisionOption[] = []
    const fallbackImages: DecisionFallbackImage[] = []

    for (let i = 0; i < inputs.length; i++) {
      const opt = inputs[i]!
      const preview = opt.preview
      const heading = decisionOptionHeading(opt, inputs)

      if ('image' in preview) {
        if (!dir) {
          throw new Refusal(
            `options[${i}].preview.image requires a session working directory to read "${preview.image}".`,
          )
        }
        let rawBytes: Buffer
        try {
          rawBytes = await readSource(
            dir,
            preview.image,
            DECISION_LIMITS.maxImageBytes,
            this.deps.platform,
          )
        } catch (error) {
          if (error instanceof SourceError) {
            throw new Refusal(`options[${i}].preview.image: ${error.message}`)
          }
          throw error
        }
        const bytes = new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
        const mimeType = detectImageMime(bytes, preview.image)
        if (!mimeType) {
          throw new Refusal(
            `options[${i}].preview.image "${preview.image}" is not a supported image (PNG, JPEG, WebP, GIF, or SVG).`,
          )
        }
        const size = probeImageSize(bytes, mimeType)
        const hash = addBlob(mimeType, bytes)
        options.push({
          id: opt.id,
          label: opt.label,
          summary: opt.summary,
          then: opt.then,
          ...(opt.recommended ? { recommended: true } : {}),
          ...(opt.role ? { role: opt.role } : {}),
          preview: {
            kind: 'image',
            blob: hash,
            mimeType,
            pngBlob: mimeType === 'image/png' ? hash : null,
            ...(size ? { width: size.width, height: size.height } : {}),
          },
        })
        fallbackImages.push({
          optionId: opt.id,
          label: heading,
          image: { kind: 'image', mimeType, blob: hash },
        })
        continue
      }

      if ('html' in preview) {
        const htmlBytes = new TextEncoder().encode(preview.html)
        const htmlBlob = addBlob('text/html; charset=utf-8', htmlBytes)
        const rendered = await this.deps
          .renderPreviewPng?.({
            kind: 'html',
            html: preview.html,
            width: DECISION_LIMITS.defaultHtmlWidth,
            height: DECISION_LIMITS.defaultHtmlHeight,
          })
          .catch(() => null)
        let pngBlob: string | null = null
        let width: number | undefined
        let height: number | undefined
        if (rendered && rendered.bytes.byteLength > 0) {
          pngBlob = addBlob('image/png', rendered.bytes)
          const probed = probeImageSize(rendered.bytes, 'image/png')
          width = rendered.width ?? probed?.width
          height = rendered.height ?? probed?.height
          fallbackImages.push({
            optionId: opt.id,
            label: heading,
            image: { kind: 'image', mimeType: 'image/png', blob: pngBlob },
          })
        }
        options.push({
          id: opt.id,
          label: opt.label,
          summary: opt.summary,
          then: opt.then,
          ...(opt.recommended ? { recommended: true } : {}),
          ...(opt.role ? { role: opt.role } : {}),
          preview: {
            kind: 'html',
            htmlBlob,
            pngBlob,
            ...(width && height ? { width, height } : {}),
          },
        })
        continue
      }

      // Artifact canvas frame preview: lock the current version and capture its PNG if available.
      const resolved = await this.deps.resolveArtifactFrame(
        caller.sessionId,
        caller.project,
        preview.artifact,
        preview.frame,
      )
      if ('error' in resolved) {
        throw new Refusal(`options[${i}].preview: ${resolved.error}`)
      }
      const rendered = await this.deps
        .renderPreviewPng?.({
          kind: 'artifact',
          artifactId: preview.artifact,
          version: resolved.version,
          frame: preview.frame,
        })
        .catch(() => null)
      let pngBlob: string | null = null
      let width = resolved.width
      let height = resolved.height
      if (rendered && rendered.bytes.byteLength > 0) {
        pngBlob = addBlob('image/png', rendered.bytes)
        const probed = probeImageSize(rendered.bytes, 'image/png')
        width = rendered.width ?? probed?.width ?? width
        height = rendered.height ?? probed?.height ?? height
        fallbackImages.push({
          optionId: opt.id,
          label: heading,
          image: { kind: 'image', mimeType: 'image/png', blob: pngBlob },
        })
      }
      options.push({
        id: opt.id,
        label: opt.label,
        summary: opt.summary,
        then: opt.then,
        ...(opt.recommended ? { recommended: true } : {}),
        ...(opt.role ? { role: opt.role } : {}),
        preview: {
          kind: 'artifact',
          artifactId: preview.artifact,
          artifactVersion: resolved.version,
          frame: preview.frame,
          pngBlob,
          ...(width && height ? { width, height } : {}),
        },
      })
    }

    return { options, fallbackImages, blobs: [...blobMap.values()] }
  }

  private trackAndFollow(
    sessionId: string,
    entryId: string,
    version: number,
    title: string,
    answer: Promise<DecisionWaitOutcome>,
  ): Promise<CallToolResult> {
    const job: PendingJob = {
      entryId,
      version,
      title,
      result: answer.then((outcome) => formatOutcomeResult(entryId, version, outcome)),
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
