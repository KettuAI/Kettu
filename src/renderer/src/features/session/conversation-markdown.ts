// A session's conversation as a Markdown file: the messages and replies as written, each tool call
// as one line the way the thread names it, and attachments by their names. Tool output, thoughts
// and Kettu's own records stay out.

import { decodeProviderModelChoice } from '@shared/agent-providers'
import { emptyReplyPrompt } from '@shared/empty-reply'
import { splitLeadingThinking } from '@shared/leading-thinking'
import { codeSpan, joinBlocks, messageMarkdown, numberRepeats } from '@shared/markdown-export'
import { withoutReplyCards } from '@shared/reply-cards'
import {
  kettuEventFrom,
  sessionReportFrom,
  type AgentId,
  type Attachment,
  type ConfigOption,
  type ContentRef,
  type SessionView,
  type SideChatEntry,
  type SideChatImage,
  type SideChatStep,
  type ThreadEntry,
  type ToolEntry,
  type UserContent,
} from '@shared/thread'

/** The words the file is written in, in the interface language. */
export interface ExportWords {
  you: string
  kettu: string
  from: (title: string) => string
  fromParent: string
  attachments: string
  image: (number: number) => string
  audio: string
  video: string
  subagent: string
  startedSession: (title: string | null) => string
  /** In place of a reply that was empty. */
  emptyReply: string
  failed: string
  cancelled: string
  /** Between a tool's name and what it acts on, as the thread writes it. */
  separator: string
}

export interface ExportContext {
  /** A finished call's label, as the thread names it. */
  toolLabel: (entry: ToolEntry) => {
    verb: string | null
    target: string | null
    kind: 'path' | 'command' | 'title' | 'tool'
  }
  /** A session's title by its id, null where the window does not know it. */
  sessionTitle: (id: string) => string | null
  words: ExportWords
}

/**
 * One piece of the conversation: a message with a heading of its own, or the agent's reply text
 * or step, which go under the agent's heading.
 */
export type ExportItem =
  | { kind: 'message'; heading: string; body: string }
  | { kind: 'reply'; text: string; heading?: string }
  | { kind: 'step'; text: string; heading?: string }

/** Words needed to format side-chat entries into the same conversation Markdown. */
export interface SideChatExportWords {
  you: string
  attachments: string
  image: (number: number) => string
  emptyReply: string
  failed: string
  stopped: string
  answering: string
}

export interface SideChatExportContext {
  agentName: (agentId: AgentId) => string
  stepLabel: (step: SideChatStep) => string
  words: SideChatExportWords
}

const MAX_STEP_CHARS = 200

/** The model the session runs on, by the name its menu shows; null where it reports none. */
export function modelName(session: Pick<SessionView, 'config'> | undefined): string | null {
  const option = session?.config.find((o) => o.category === 'model' && o.type === 'select')
  if (!option) return null
  return option.choices?.find((choice) => choice.value === option.value)?.name ?? null
}

/**
 * Resolves a recorded model identifier from a side-chat entry into its menu label without reading
 * the session's current selected model. Falls back to the raw (or decoded provider) model id.
 */
export function recordedModelName(
  rawModel: string,
  configs: readonly (readonly ConfigOption[] | undefined)[],
): string {
  const decoded = decodeProviderModelChoice(rawModel)
  const target = decoded ? decoded.modelId : rawModel
  for (const config of configs) {
    const option = config?.find((o) => o.category === 'model' && o.type === 'select')
    const choices = option?.choices
    if (!choices || choices.length === 0) continue
    const byValue = choices.find((choice) => choice.value === rawModel)
    if (byValue) {
      if (byValue.shownAs) {
        const canonical = choices.find((choice) => choice.value === byValue.shownAs)
        if (canonical) return canonical.name
      }
      return byValue.name
    }
    const byModelId = choices.filter((choice) => choice.modelId === target)
    if (byModelId.length === 1) return byModelId[0]!.name
    if (byModelId.length > 1) {
      const canonical = byModelId.find((choice) => !choice.shownAs)
      return canonical ? canonical.name : byModelId[0]!.name
    }
  }
  return target
}

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  const chars = Array.from(line)
  return chars.length > MAX_STEP_CHARS ? `${chars.slice(0, MAX_STEP_CHARS - 1).join('')}…` : line
}

function refName(
  ref: ContentRef,
  images: () => number,
  words: Pick<ExportWords, 'image'> & Partial<Pick<ExportWords, 'audio' | 'video'>>,
): string {
  switch (ref.kind) {
    case 'image':
      return words.image(images())
    case 'audio':
      return ref.name ?? words.audio ?? 'Audio'
    case 'video':
      return ref.name ?? words.video ?? 'Video'
    case 'link':
      return ref.name || oneLine(ref.uri)
    case 'attachment':
      return ref.attachment.name
    case 'terminal':
    case 'page':
    case 'device':
    case 'plugin':
      return ref.name
    case 'unsupported':
      return ref.label
  }
}

/** A message's text as written, then its attachments by name on a line of their own. */
function body(
  text: string[],
  refs: ContentRef[],
  words: Pick<ExportWords, 'attachments' | 'image'> & Partial<Pick<ExportWords, 'audio' | 'video'>>,
): string {
  let image = 0
  const names = numberRepeats(refs.map((ref) => codeSpan(refName(ref, () => ++image, words))))
  // Closed as a whole: a block may go on in the text after an attachment.
  const written = messageMarkdown(text.filter((part) => part.trim() !== '').join('\n\n'))
  return joinBlocks([
    written,
    ...(names.length > 0 ? [`${words.attachments}: ${names.join(', ')}`] : []),
  ])
}

function userBody(content: UserContent[], words: ExportWords): string {
  const text: string[] = []
  const refs: ContentRef[] = []
  for (const part of content) {
    if (part.type === 'text') text.push(part.text)
    else refs.push(part.ref)
  }
  return body(text, refs, words)
}

function stepText(entry: ToolEntry, context: ExportContext): string {
  const { words } = context
  const label = context.toolLabel(entry)
  // A path or a command is code; a title or a tool's argument reads as the thread writes it.
  const target =
    label.target === null
      ? null
      : label.kind === 'path' || label.kind === 'command'
        ? codeSpan(oneLine(label.target))
        : oneLine(label.target)
  const name =
    label.verb && target
      ? `${label.verb}${label.kind === 'tool' ? words.separator : ' '}${target}`
      : (label.verb ?? target ?? '')
  const status =
    entry.status === 'failed'
      ? ` (${words.failed})`
      : entry.status === 'cancelled'
        ? ` (${words.cancelled})`
        : ''
  return `${name}${status}`
}

/** The items of entries in thread order; a page at a time keeps a long thread out of memory. */
export function exportItems(entries: readonly ThreadEntry[], context: ExportContext): ExportItem[] {
  const { words } = context
  const items: ExportItem[] = []
  const thread = {
    order: entries.map((entry) => entry.id),
    byId: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
  }
  for (const entry of entries) {
    switch (entry.kind) {
      case 'user': {
        // Card answers, Kettu event notices/dividers, and session reports are thread records.
        if (entry.approval || kettuEventFrom(entry) || sessionReportFrom(entry)) break
        const heading = entry.kettu
          ? words.kettu
          : entry.from
            ? words.from(entry.from.bot?.name ?? entry.from.title)
            : words.you
        items.push({ kind: 'message', heading, body: userBody(entry.content, words) })
        break
      }
      case 'session_message': {
        const sender = entry.senderId ? context.sessionTitle(entry.senderId) : null
        const heading = sender ? words.from(sender) : words.fromParent
        items.push({ kind: 'message', heading, body: userBody(entry.content, words) })
        break
      }
      case 'agent': {
        const text = body(
          [withoutReplyCards(splitLeadingThinking(entry.markdown).body)],
          entry.attachments,
          words,
        )
        if (text) items.push({ kind: 'reply', text })
        break
      }
      case 'decision': {
        const text = messageMarkdown(entry.fallbackMarkdown)
        if (text) items.push({ kind: 'reply', text })
        break
      }
      case 'turn_end':
        if (emptyReplyPrompt(thread, entry.id))
          items.push({ kind: 'reply', text: words.emptyReply })
        break
      case 'tool':
        items.push({ kind: 'step', text: stepText(entry, context) })
        break
      case 'subagent': {
        const title = context.sessionTitle(entry.sessionId)
        const text = title ? `${words.subagent}${words.separator}${title}` : words.subagent
        items.push({ kind: 'step', text })
        break
      }
      case 'session_started':
        items.push({
          kind: 'step',
          text: words.startedSession(context.sessionTitle(entry.sessionId)),
        })
        break
      case 'remote_delegation': {
        const title = context.sessionTitle(entry.targetSessionId) ?? entry.targetTitle
        const place = entry.targetProjectName
          ? `${entry.targetHostName} / ${entry.targetProjectName}`
          : entry.targetHostName
        if (entry.phase === 'started') {
          items.push({
            kind: 'step',
            text: `${words.startedSession(title)} (${place})`,
          })
        } else {
          const status =
            entry.outcome === 'failed'
              ? ` (${words.failed})`
              : entry.outcome === 'stopped'
                ? ` (${words.cancelled})`
                : ''
          const detail = entry.error ?? entry.summary
          items.push({
            kind: 'step',
            text: detail
              ? `${title} (${place})${status}: ${oneLine(detail)}`
              : `${title} (${place})${status}`,
          })
        }
        break
      }
    }
  }
  return items
}

function sideImageRefs(images?: readonly SideChatImage[]): ContentRef[] {
  if (!images || images.length === 0) return []
  return images.map((img) =>
    img.name.trim() !== ''
      ? {
          kind: 'attachment',
          attachment: { id: img.id, type: 'image', name: img.name } as Attachment,
        }
      : { kind: 'image', mimeType: img.mimeType, blob: img.blob },
  )
}

function sideQuestionBody(
  question: string,
  quote: string | null,
  images: readonly SideChatImage[] | undefined,
  words: SideChatExportWords,
): string {
  const parts: string[] = []
  if (quote && quote.trim() !== '') {
    const quoted = messageMarkdown(quote)
      .split('\n')
      .map((line) => (line ? `> ${line}` : '>'))
      .join('\n')
    parts.push(quoted)
  }
  if (question.trim() !== '') parts.push(question)
  return body(parts, sideImageRefs(images), words)
}

/** Side-chat entries as ExportItems for `conversationMarkdown`, keeping main-thread content out. */
export function sideChatExportItems(
  entries: readonly SideChatEntry[],
  context: SideChatExportContext,
): ExportItem[] {
  const { words } = context
  const items: ExportItem[] = []
  for (const entry of entries) {
    items.push({
      kind: 'message',
      heading: words.you,
      body: sideQuestionBody(entry.question, entry.quote, entry.images, words),
    })
    for (const steer of entry.steers ?? []) {
      items.push({
        kind: 'message',
        heading: words.you,
        body: sideQuestionBody(steer.question, steer.quote, steer.images, words),
      })
    }
    const heading = context.agentName(entry.agentId)
    for (const step of entry.steps) {
      items.push({ kind: 'step', heading, text: oneLine(context.stepLabel(step)) })
    }
    const answerText = body([withoutReplyCards(splitLeadingThinking(entry.answer).body)], [], words)
    if (answerText) items.push({ kind: 'reply', heading, text: answerText })
    if (entry.status === 'failed') {
      const detail = entry.error?.trim()
      items.push({
        kind: 'reply',
        heading,
        text: detail ? `${words.failed}: ${oneLine(detail)}` : words.failed,
      })
    } else if (entry.status === 'stopped') {
      items.push({ kind: 'reply', heading, text: `(${words.stopped})` })
    } else if (entry.status === 'answering') {
      if (!answerText && entry.steps.length === 0) {
        items.push({ kind: 'reply', heading, text: words.answering })
      }
    } else if (!answerText && entry.steps.length === 0) {
      items.push({ kind: 'reply', heading, text: words.emptyReply })
    }
  }
  return items
}

/**
 * The whole file: the title, the facts about the session as a list, then each message under its
 * heading and the agent's replies under `agent`, its steps as a list between them.
 */
export function conversationMarkdown(
  head: { title: string; facts: readonly string[]; agent: string },
  items: readonly ExportItem[],
): string {
  const blocks = [`# ${oneLine(head.title)}`]
  if (head.facts.length > 0) blocks.push(head.facts.map((fact) => `- ${fact}`).join('\n'))
  blocks.push('---')
  let replyHeading: string | null = null
  let steps: string[] = []
  const endSteps = () => {
    if (steps.length > 0) blocks.push(steps.map((step) => `- ${step}`).join('\n'))
    steps = []
  }
  for (const item of items) {
    if (item.kind === 'message') {
      endSteps()
      blocks.push(`## ${oneLine(item.heading)}`)
      if (item.body) blocks.push(item.body)
      replyHeading = null
      continue
    }
    const targetHeading = oneLine(item.heading ?? head.agent)
    if (replyHeading !== targetHeading) {
      endSteps()
      blocks.push(`## ${targetHeading}`)
      replyHeading = targetHeading
    }
    if (item.kind === 'step') steps.push(item.text)
    else {
      endSteps()
      blocks.push(item.text)
    }
  }
  endSteps()
  return `${joinBlocks(blocks)}\n`
}
