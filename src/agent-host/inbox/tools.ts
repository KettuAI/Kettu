// Kettu's non-blocking Inbox (`post_inbox`) MCP tool.
// Lets any agent post hand_off, default_chosen, report, or failed items to the user's Inbox
// without blocking the running turn or inflating blocking approval badge counts.

import { createHash } from 'node:crypto'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import {
  AGENT_INBOX_KINDS,
  AGENT_INBOX_LIMITS,
  AGENT_INBOX_RENDER_KINDS,
  defaultAgentInboxRenderKind,
  formatAgentInboxItemsFallbackMarkdown,
  isAgentInboxKind,
  isAgentInboxRenderKind,
  validateAgentInboxArtifactsInput,
  validateAgentInboxContext,
  validateAgentInboxFacts,
  validateAgentInboxItemsInput,
  validateAgentInboxLink,
  validateAgentInboxOptionsInput,
  validateAgentInboxSuggestions,
  validateAgentInboxTitle,
  type AgentInboxArtifact,
  type AgentInboxFact,
  type AgentInboxKind,
  type AgentInboxLink,
  type AgentInboxOption,
  type AgentInboxOptionInput,
  type AgentInboxOptionPreview,
  type AgentInboxRenderKind,
  type AgentInboxSubItem,
} from '@shared/agent-inbox'
import type { Platform } from '@shared/platform'
import { readSource, SourceError } from '../artifacts/sources'
import type { Caller } from '../artifacts/tools'
import { detectImageMime, probeImageSize, type DecisionRenderedPng } from '../decision/tools'
import type { StoredBlob } from '../threads/model'

export const POST_INBOX_TOOL = 'post_inbox'
export const INBOX_TOOL_NAMES = [POST_INBOX_TOOL]

export const INBOX_TOOLS: Tool[] = [
  {
    name: POST_INBOX_TOOL,
    title: 'Post a non-blocking message to Inbox',
    description:
      'Posts a non-blocking message to the sidebar Inbox page (Chinese UI: "收件箱", distinct ' +
      'from Settings > Remote Access > File Inbox) without pausing this turn. Finished turns do ' +
      'not post to Inbox automatically—the sidebar already marks them with an unread dot. NEVER ' +
      'call post_inbox after an ordinary turn for routine progress recaps ("finished / updated N ' +
      'files"). Call it only when human attention or a decision is genuinely needed: hand_off ' +
      '(external user step or multi-item decisions), default_chosen (proceeded with a default so ' +
      'the user can keep or switch), report (explicit review/acceptance of a key deliverable), or ' +
      'failed (unattended non-blocking failure recovery). Use `items` only when asking the user ' +
      'to decide two or more independent things in one message (such as triaging separate issues ' +
      'or feedback); do not use `items` for a single decision. Returns { id, status: "open" } immediately.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: [...AGENT_INBOX_KINDS],
          description:
            'hand_off (external user step), default_chosen (picked a default and kept going so the ' +
            'user can keep or switch), report (explicit review/acceptance of a key deliverable, never ' +
            'a routine progress update), or failed (unattended non-blocking failure needing recovery).',
        },
        title: {
          type: 'string',
          minLength: 1,
          maxLength: AGENT_INBOX_LIMITS.maxTitleChars,
          description: 'Concise one-line Inbox headline.',
        },
        renderKind: {
          type: 'string',
          enum: [...AGENT_INBOX_RENDER_KINDS],
          description: 'Optional card style: question, pick, approval, decision, or report.',
        },
        context: {
          type: 'string',
          maxLength: AGENT_INBOX_LIMITS.maxContextChars,
          description: 'Optional short Markdown prose explaining context or next steps.',
        },
        items: {
          type: 'array',
          minItems: 1,
          maxItems: AGENT_INBOX_LIMITS.maxItems,
          description:
            'Optional list of independent decisions to answer in one message (use when there are ' +
            'two or more unrelated things for the user to decide; omit for a single decision).',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', minLength: 1, maxLength: AGENT_INBOX_LIMITS.maxItemIdChars },
              title: {
                type: 'string',
                minLength: 1,
                maxLength: AGENT_INBOX_LIMITS.maxItemTitleChars,
              },
              tag: { type: 'string', minLength: 1, maxLength: AGENT_INBOX_LIMITS.maxItemTagChars },
              context: {
                type: 'string',
                maxLength: AGENT_INBOX_LIMITS.maxItemContextChars,
                description: 'Optional short Markdown prose for this item.',
              },
              choices: {
                type: 'array',
                minItems: 1,
                maxItems: AGENT_INBOX_LIMITS.maxItemChoices,
                items: {
                  type: 'object',
                  properties: {
                    id: {
                      type: 'string',
                      minLength: 1,
                      maxLength: AGENT_INBOX_LIMITS.maxItemChoiceIdChars,
                    },
                    title: {
                      type: 'string',
                      minLength: 1,
                      maxLength: AGENT_INBOX_LIMITS.maxItemChoiceTitleChars,
                    },
                    recommended: { type: 'boolean' },
                  },
                  required: ['id', 'title'],
                  additionalProperties: false,
                },
              },
            },
            required: ['id', 'title', 'choices'],
            additionalProperties: false,
          },
        },
        options: {
          type: 'array',
          minItems: 1,
          maxItems: AGENT_INBOX_LIMITS.maxOptions,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', minLength: 1, maxLength: AGENT_INBOX_LIMITS.maxOptionIdChars },
              title: {
                type: 'string',
                minLength: 1,
                maxLength: AGENT_INBOX_LIMITS.maxOptionTitleChars,
              },
              summary: { type: 'string', maxLength: AGENT_INBOX_LIMITS.maxOptionSummaryChars },
              recommended: { type: 'boolean' },
              pros: { type: 'array', items: { type: 'string' } },
              cons: { type: 'array', items: { type: 'string' } },
              preview: {
                type: 'object',
                properties: {
                  artifact: { type: 'string' },
                  frame: { type: 'string' },
                  image: { type: 'string' },
                  html: { type: 'string' },
                },
                additionalProperties: false,
              },
            },
            required: ['id', 'title'],
            additionalProperties: false,
          },
        },
        facts: {
          type: 'array',
          maxItems: AGENT_INBOX_LIMITS.maxFacts,
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              value: { type: 'string' },
              mono: { type: 'boolean' },
            },
            required: ['label', 'value'],
            additionalProperties: false,
          },
        },
        suggestions: {
          type: 'array',
          maxItems: AGENT_INBOX_LIMITS.maxSuggestions,
          items: { type: 'string' },
        },
        link: {
          type: 'object',
          properties: {
            label: { type: 'string' },
            url: { type: 'string' },
            subtitle: { type: 'string' },
          },
          required: ['label', 'url'],
          additionalProperties: false,
        },
        artifacts: {
          type: 'array',
          maxItems: AGENT_INBOX_LIMITS.maxArtifacts,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              kind: { type: 'string' },
              version: { type: 'integer' },
            },
            required: ['id'],
            additionalProperties: false,
          },
        },
      },
      required: ['kind', 'title'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
]

const NAMES = new Set(INBOX_TOOL_NAMES)

export function isInboxToolName(name: string): boolean {
  return NAMES.has(name)
}

export interface PostInboxRequest {
  kind: AgentInboxKind
  renderKind: AgentInboxRenderKind
  title: string
  context?: string
  intro?: string
  items?: AgentInboxSubItem[]
  options?: AgentInboxOption[]
  facts?: AgentInboxFact[]
  suggestions?: string[]
  link?: AgentInboxLink
  artifacts?: AgentInboxArtifact[]
  blobs: StoredBlob[]
}

export interface PostInboxResult {
  id: string
  title: string
  status: 'open'
}

export interface InboxToolsDeps {
  platform?: Platform
  resolveArtifactFrame(
    sessionId: string,
    projectPath: string,
    artifactId: string,
    frame: string,
  ): Promise<{ version: number; width?: number; height?: number } | { error: string }>
  resolveArtifactInfo?(
    projectPath: string,
    artifactId: string,
  ): Promise<{ title: string; kind?: string; version?: number } | null>
  renderPreviewPng?(
    target:
      | { kind: 'html'; html: string; width: number; height: number }
      | { kind: 'artifact'; artifactId: string; version: number; frame: string },
  ): Promise<DecisionRenderedPng | null>
  post(sessionId: string, req: PostInboxRequest): PostInboxResult | null
}

class Refusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'Refusal'
  }
}

const ALLOWED_KEYS = new Set([
  'kind',
  'title',
  'renderKind',
  'context',
  'items',
  'options',
  'facts',
  'suggestions',
  'link',
  'artifacts',
])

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

export class InboxTools {
  constructor(private readonly deps: InboxToolsDeps) {}

  async call(caller: Caller, name: string, input: unknown): Promise<CallToolResult> {
    if (name !== POST_INBOX_TOOL) return failed(`Unknown tool ${name}.`)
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

    if (!isAgentInboxKind(input.kind)) {
      throw new Refusal(`kind must be one of ${AGENT_INBOX_KINDS.map((k) => `"${k}"`).join(', ')}.`)
    }
    const kind = input.kind

    const titleCheck = validateAgentInboxTitle(input.title)
    if (!titleCheck.ok) throw new Refusal(titleCheck.error)
    const title = titleCheck.value

    const contextCheck = validateAgentInboxContext(input.context)
    if (!contextCheck.ok) throw new Refusal(contextCheck.error)

    const itemsCheck = validateAgentInboxItemsInput(input.items)
    if (!itemsCheck.ok) throw new Refusal(itemsCheck.error)

    const optionsCheck = validateAgentInboxOptionsInput(input.options)
    if (!optionsCheck.ok) throw new Refusal(optionsCheck.error)

    if (itemsCheck.value && optionsCheck.value) {
      throw new Refusal('items cannot be combined with options.')
    }

    let renderKind: AgentInboxRenderKind
    if (input.renderKind !== undefined) {
      if (!isAgentInboxRenderKind(input.renderKind)) {
        throw new Refusal(
          `renderKind must be one of ${AGENT_INBOX_RENDER_KINDS.map((k) => `"${k}"`).join(', ')}.`,
        )
      }
      renderKind = input.renderKind
    } else {
      renderKind = defaultAgentInboxRenderKind(kind, optionsCheck.value)
    }

    const factsCheck = validateAgentInboxFacts(input.facts)
    if (!factsCheck.ok) throw new Refusal(factsCheck.error)

    const suggestionsCheck = validateAgentInboxSuggestions(input.suggestions)
    if (!suggestionsCheck.ok) throw new Refusal(suggestionsCheck.error)

    const linkCheck = validateAgentInboxLink(input.link)
    if (!linkCheck.ok) throw new Refusal(linkCheck.error)

    const artifactsCheck = validateAgentInboxArtifactsInput(input.artifacts)
    if (!artifactsCheck.ok) throw new Refusal(artifactsCheck.error)

    const resolvedOptions = optionsCheck.value
      ? await this.resolveOptions(caller, optionsCheck.value)
      : { options: undefined, blobs: [] as StoredBlob[] }

    let artifacts: AgentInboxArtifact[] | undefined
    if (artifactsCheck.value) {
      artifacts = await Promise.all(
        artifactsCheck.value.map(async (entry): Promise<AgentInboxArtifact> => {
          if (entry.title) {
            return {
              id: entry.id,
              title: entry.title,
              ...(entry.kind !== undefined ? { kind: entry.kind } : {}),
              ...(entry.version !== undefined ? { version: entry.version } : {}),
            }
          }
          const found = await this.deps
            .resolveArtifactInfo?.(caller.project, entry.id)
            .catch(() => null)
          return {
            id: entry.id,
            title: found?.title ?? entry.id,
            ...(entry.kind !== undefined
              ? { kind: entry.kind }
              : found?.kind !== undefined
                ? { kind: found.kind }
                : {}),
            ...(entry.version !== undefined
              ? { version: entry.version }
              : found?.version !== undefined
                ? { version: found.version }
                : {}),
          }
        }),
      )
    }

    const subItems: AgentInboxSubItem[] | undefined = itemsCheck.value
      ? itemsCheck.value.map((sub) => ({
          id: sub.id,
          title: sub.title,
          ...(sub.tag !== undefined ? { tag: sub.tag } : {}),
          ...(sub.context !== undefined ? { context: sub.context } : {}),
          choices: sub.choices.map((c) => ({
            id: c.id,
            title: c.title,
            ...(c.recommended ? { recommended: true } : {}),
          })),
        }))
      : undefined

    // Keep storage/wire identical when `items` is absent. When `items` is present, populate
    // `context` with a Markdown rendering of all items so older clients can still read and reply,
    // while storing the original opening prose in `intro` so newer clients never duplicate it.
    const intro = subItems ? contextCheck.value : undefined
    const context = subItems
      ? formatAgentInboxItemsFallbackMarkdown(intro, subItems)
      : contextCheck.value

    const posted = this.deps.post(caller.sessionId, {
      kind,
      renderKind,
      title,
      ...(context !== undefined ? { context } : {}),
      ...(intro !== undefined ? { intro } : {}),
      ...(subItems ? { items: subItems } : {}),
      ...(resolvedOptions.options ? { options: resolvedOptions.options } : {}),
      ...(factsCheck.value ? { facts: factsCheck.value } : {}),
      ...(suggestionsCheck.value ? { suggestions: suggestionsCheck.value } : {}),
      ...(linkCheck.value ? { link: linkCheck.value } : {}),
      ...(artifacts ? { artifacts } : {}),
      blobs: resolvedOptions.blobs,
    })

    if (!posted) {
      throw new Refusal('This session is not available, so no Inbox message can be posted.')
    }

    return reply(
      `Posted "${posted.title}" to Inbox (${posted.id}). ` +
        'Continue your turn; Kettu will notify this session if the user replies or changes the choice.',
      { id: posted.id, status: posted.status },
    )
  }

  private async resolveOptions(
    caller: Caller,
    inputs: readonly AgentInboxOptionInput[],
  ): Promise<{ options: AgentInboxOption[]; blobs: StoredBlob[] }> {
    const blobMap = new Map<string, StoredBlob>()
    const addBlob = (mime: string, data: Uint8Array): string => {
      const hash = sha256(data)
      if (!blobMap.has(hash)) blobMap.set(hash, { hash, mime, data })
      return hash
    }

    const dir = caller.folder ?? caller.project
    const options: AgentInboxOption[] = []

    for (let i = 0; i < inputs.length; i++) {
      const opt = inputs[i]!
      let resolvedPreview: AgentInboxOptionPreview | undefined

      if (opt.preview) {
        const preview = opt.preview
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
              AGENT_INBOX_LIMITS.maxImageBytes,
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
          resolvedPreview = {
            kind: 'image',
            blob: hash,
            mimeType,
            pngBlob: mimeType === 'image/png' ? hash : null,
            ...(size ? { width: size.width, height: size.height } : {}),
          }
        } else if ('html' in preview) {
          const htmlBytes = new TextEncoder().encode(preview.html)
          const htmlBlob = addBlob('text/html; charset=utf-8', htmlBytes)
          const rendered = await this.deps
            .renderPreviewPng?.({
              kind: 'html',
              html: preview.html,
              width: AGENT_INBOX_LIMITS.defaultHtmlWidth,
              height: AGENT_INBOX_LIMITS.defaultHtmlHeight,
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
          }
          resolvedPreview = {
            kind: 'html',
            htmlBlob,
            pngBlob,
            ...(width && height ? { width, height } : {}),
          }
        } else {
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
          }
          resolvedPreview = {
            kind: 'artifact',
            artifactId: preview.artifact,
            artifactVersion: resolved.version,
            frame: preview.frame,
            pngBlob,
            ...(width && height ? { width, height } : {}),
          }
        }
      }

      options.push({
        id: opt.id,
        title: opt.title,
        ...(opt.summary !== undefined ? { summary: opt.summary } : {}),
        ...(opt.recommended ? { recommended: true } : {}),
        ...(opt.pros ? { pros: opt.pros } : {}),
        ...(opt.cons ? { cons: opt.cons } : {}),
        ...(resolvedPreview ? { preview: resolvedPreview } : {}),
      })
    }

    return { options, blobs: [...blobMap.values()] }
  }
}
