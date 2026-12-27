// Pure Codex turn, usage, prompt-input, and side-question formatting helpers.

import type { SideChatStep, TokenTotals } from '@shared/thread'
import type { HistoryMessage, PromptBlock, PromptOptions, SessionOptions } from '../connection'
import type {
  JsonValue,
  SandboxMode,
  SandboxPolicy,
  ThreadItem,
  TokenUsageBreakdown,
  UserInput,
} from './protocol'
import { shouldWrapSubagentNotification, wrapSubagentNotification } from './subagent-notification'

export function totals(usage: TokenUsageBreakdown): TokenTotals {
  return {
    total: usage.totalTokens,
    // Codex counts the cached and cache-written input in its input; Kettu counts them apart.
    input: Math.max(0, usage.inputTokens - usage.cachedInputTokens - usage.cacheWriteInputTokens),
    output: usage.outputTokens,
    thought: usage.reasoningOutputTokens,
    cacheRead: usage.cachedInputTokens,
    cacheWrite: usage.cacheWriteInputTokens,
  }
}

export function addUsage(
  sum: TokenUsageBreakdown | null,
  next: TokenUsageBreakdown,
): TokenUsageBreakdown {
  if (!sum) return { ...next }
  return {
    totalTokens: sum.totalTokens + next.totalTokens,
    inputTokens: sum.inputTokens + next.inputTokens,
    cachedInputTokens: sum.cachedInputTokens + next.cachedInputTokens,
    cacheWriteInputTokens: sum.cacheWriteInputTokens + next.cacheWriteInputTokens,
    outputTokens: sum.outputTokens + next.outputTokens,
    reasoningOutputTokens: sum.reasoningOutputTokens + next.reasoningOutputTokens,
  }
}

export function sameUsage(a: TokenUsageBreakdown, b: TokenUsageBreakdown): boolean {
  return (
    a.totalTokens === b.totalTokens &&
    a.inputTokens === b.inputTokens &&
    a.cachedInputTokens === b.cachedInputTokens &&
    a.cacheWriteInputTokens === b.cacheWriteInputTokens &&
    a.outputTokens === b.outputTokens &&
    a.reasoningOutputTokens === b.reasoningOutputTokens
  )
}

/** `[@name](uri)`, as codex-acp sent a file link, which a replay reads back as an attachment. */
function fileLink(name: string | null, uri: string): string {
  if (name) return `[@${name}](${uri})`
  if (uri.startsWith('file://')) {
    const file = uri.replace('file://', '')
    return `[@${file.split('/').pop() ?? file}](${uri})`
  }
  return uri
}

/** Earlier messages as the Responses API items `thread/inject_items` appends to the history. */
export function historyItems(messages: readonly HistoryMessage[]): JsonValue[] {
  return messages.map((message) => ({
    type: 'message',
    role: message.role,
    content: [{ type: message.role === 'user' ? 'input_text' : 'output_text', text: message.text }],
  }))
}

/** Kettu's prompt blocks as Codex's input, in the forms codex-acp sent them. */
export function userInputs(prompt: readonly PromptBlock[], options?: PromptOptions): UserInput[] {
  const inputs = prompt.map((block): UserInput => {
    switch (block.type) {
      case 'text':
        return { type: 'text', text: block.text, text_elements: [] }
      case 'image':
        return { type: 'image', url: `data:${block.mimeType};base64,${block.data}` }
      case 'resource_link':
        return { type: 'text', text: fileLink(block.name, block.uri), text_elements: [] }
      case 'audio':
        return {
          type: 'text',
          text: block.uri ? fileLink(null, block.uri) : block.mimeType,
          text_elements: [],
        }
      case 'resource': {
        const { uri } = block.resource
        return {
          type: 'text',
          text:
            'text' in block.resource
              ? `${fileLink(null, uri)}\n<context ref="${uri}">\n${block.resource.text}\n</context>`
              : fileLink(null, uri),
          text_elements: [],
        }
      }
    }
  })
  if (!shouldWrapSubagentNotification(options)) return inputs
  return inputs.map((input) =>
    input.type === 'text' && input.text !== ''
      ? { ...input, text: wrapSubagentNotification(input.text) }
      : input,
  )
}

export function sandboxMode(policy: SandboxPolicy): SandboxMode {
  if (policy.type === 'readOnly') return 'read-only'
  if (policy.type === 'dangerFullAccess') return 'danger-full-access'
  return 'workspace-write'
}

/** What a side question's read-only fork looked at, as the side chat lists it. */
export function sideStep(item: ThreadItem): SideChatStep | null {
  switch (item.type) {
    case 'commandExecution': {
      const action = item.commandActions[0]
      if (action?.type === 'read') return { kind: 'read', title: action.name }
      if (action?.type === 'search')
        return { kind: 'search', title: action.query ?? action.command }
      if (action?.type === 'listFiles')
        return { kind: 'read', title: action.path ?? action.command }
      return { kind: 'run', title: item.command }
    }
    case 'webSearch':
      return { kind: 'search', title: item.query }
    case 'mcpToolCall':
      return { kind: 'other', title: `${item.server} ${item.tool}` }
    default:
      return null
  }
}

/** The servers' paragraphs, Kettu's memory and the role for the model, as a thread takes them. */
export function developerInstructions(
  options: SessionOptions,
): { developerInstructions: string } | Record<string, never> {
  const prompts = [
    ...(options.mcpServers ?? []).flatMap((server) =>
      server.type === 'stdio' ? [] : (server.prompt ?? []),
    ),
    ...(options.suggestMarkerPrompt ? [options.suggestMarkerPrompt] : []),
    ...(options.memory ? [options.memory.text] : []),
    ...(options.role ? [options.role] : []),
    ...(options.workspace ? [options.workspace] : []),
    ...(options.botContext ? [options.botContext] : []),
  ]
  return prompts.length > 0 ? { developerInstructions: prompts.join('\n\n') } : {}
}
