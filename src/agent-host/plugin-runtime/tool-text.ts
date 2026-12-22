// A tool call's output as one text for a plugin: what it printed or returned, and each change to a
// file as the lines taken out and put in.

import {
  unwrapFencedOutput,
  type AgentId,
  type DiffContent,
  type ToolContent,
  type ToolEntry,
} from '@shared/thread'
import { cutStart, trimTurnAssistant, type RenderedTurn } from '../carried-context'

function lines(text: string | null, mark: string): string {
  if (text === null || text === '') return ''
  return text
    .replace(/\n$/, '')
    .split('\n')
    .map((line) => `${mark}${line}\n`)
    .join('')
}

function diffText(diff: DiffContent): string {
  const hunks = diff.hunks ?? [diff]
  const body = hunks.map((hunk) => {
    const at =
      hunk.oldStart !== undefined && hunk.newStart !== undefined
        ? `@@ -${hunk.oldStart} +${hunk.newStart} @@\n`
        : ''
    return `${at}${lines(hunk.oldText, '-')}${lines(hunk.newText, '+')}`
  })
  return `edited ${diff.path}\n${body.join('')}`.replace(/\n$/, '')
}

export function toolOutputText(content: readonly ToolContent[]): string {
  return content
    .map((item) => {
      if (item.type === 'markdown') return unwrapFencedOutput(item.markdown)
      return item.type === 'diff' ? diffText(item) : ''
    })
    .filter((text) => text !== '')
    .join('\n')
}

/** One turn's side of a conversation, trimmed to fit within this limit. */
const TURN_BYTES = 24 * 1024
const TOOL_TITLE_CHARS = 500
const TOOL_INPUT_CHARS = 8_000
/** The most one page with tool calls holds as JSON, well under what may cross to a plugin at once. */
export const TOOLS_PAGE_CHARS = 700_000

export interface PluginTurn {
  number: number
  agent: AgentId
  user: string
  assistant: string
  tools?: PluginToolCall[]
  /** How many of its first tool calls were left out, when one turn made more than a page holds. */
  toolsOmitted?: number
}

export interface PluginToolCall {
  id: string
  title: string
  kind: ToolEntry['toolKind']
  status: ToolEntry['status']
  input: string | null
  /** The length of the whole input, which `input` is the start of. */
  inputChars: number
  output: string
  /** The length of the whole output, of which `output` holds the start and the end. */
  outputChars: number
}

/** The start and the end of a text, with a line between them that says how much is missing. */
export function cutOutput(text: string, max: number): string {
  if (text.length <= max) return text
  const half = Math.floor(max / 2)
  const start = text.slice(0, half).replace(/[\ud800-\udbff]$/, '')
  const end = half === 0 ? '' : text.slice(-half).replace(/^[\udc00-\udfff]/, '')
  return `${start}\n[${text.length - start.length - end.length} characters left out]\n${end}`
}

function toolCall(entry: ToolEntry, inputMax: number, outputMax: number): PluginToolCall {
  const input = entry.rawInput ?? null
  const output = toolOutputText(entry.content)
  return {
    id: entry.id,
    title: entry.title.slice(0, TOOL_TITLE_CHARS),
    kind: entry.toolKind,
    status: entry.status,
    input: input === null ? null : input.slice(0, inputMax),
    inputChars: input?.length ?? 0,
    output: cutOutput(output, outputMax),
    outputChars: output.length,
  }
}

export function pluginTurn(turn: RenderedTurn): PluginTurn {
  return {
    number: turn.number,
    agent: turn.agentId,
    user: cutStart(turn.user, TURN_BYTES),
    assistant: trimTurnAssistant(turn, TURN_BYTES),
  }
}

/**
 * The turns of a page with their tool calls, oldest first. A page that would be too large to cross
 * holds fewer turns, the latest of them, and the rest come with the next page. A single turn too
 * large on its own gets shorter outputs, and past that loses its first calls, which it says.
 */
export function turnsWithTools(turns: readonly RenderedTurn[], outputChars: number): PluginTurn[] {
  const page: PluginTurn[] = []
  let room = TOOLS_PAGE_CHARS
  for (const turn of [...turns].reverse()) {
    const entries = turn.tools ?? []
    const base = pluginTurn(turn)
    let most = { input: TOOL_INPUT_CHARS, output: outputChars }
    let tools: PluginToolCall[] = []
    const fit = (): number => {
      tools = entries.map((entry) => toolCall(entry, most.input, most.output))
      return JSON.stringify({ ...base, tools }).length
    }
    let size = fit()
    if (size > room && page.length > 0) break
    while (size > room && (most.input > 0 || most.output > 0)) {
      const less = (chars: number): number => (chars > 200 ? Math.floor(chars / 4) : 0)
      most = { input: less(most.input), output: less(most.output) }
      size = fit()
    }
    while (size > room && tools.length > 0) {
      tools = tools.slice(Math.ceil(tools.length / 10))
      size = JSON.stringify({ ...base, tools }).length
    }
    const omitted = entries.length - tools.length
    page.push({ ...base, tools, ...(omitted > 0 ? { toolsOmitted: omitted } : {}) })
    room -= size
  }
  return page.reverse()
}
