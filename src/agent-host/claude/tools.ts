// How a Claude Code tool call shows in a thread: its title, kind, locations and content, from
// the tool's name and input, then from its result.

import path from 'node:path'
import { crlfToLf, encodeOldEol } from '@shared/diff-hunks'
import type { ContentRef, ToolContent, ToolEntry, ToolKind } from '@shared/thread'
import { toLf } from '../session-updates'
import type { ContentBlock, ToolResultBlock } from './sdk'

export interface ToolView {
  title: string
  toolKind: ToolKind
  locations: ToolEntry['locations']
  content: ToolContent[]
  question?: string
}

/** One of the questions AskUserQuestion puts to the user, with the answers it offers. */
export interface AskedQuestion {
  question: string
  header: string
  multiSelect: boolean
  options: { label: string; description: string }[]
}

type Input = Record<string, unknown>

function asInput(input: unknown): Input {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
    ? (input as Input)
    : {}
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

function uniqueLocations(paths: (string | undefined)[]): ToolEntry['locations'] {
  const out: ToolEntry['locations'] = []
  const seen = new Set<string>()
  for (const candidate of paths) {
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    out.push({ path: candidate })
  }
  return out
}

/** A path relative to the session's folder when it lies inside it. */
export function displayPath(file: string, cwd: string): string {
  const root = path.resolve(cwd)
  const resolved = path.resolve(file)
  return resolved === root || resolved.startsWith(root + path.sep)
    ? path.relative(root, resolved)
    : file
}

/** Text in a fence longer than any it holds, so it shows as written. */
export function fenced(body: string, info = ''): string {
  let fence = '```'
  for (const [run] of body.matchAll(/^`{3,}/gm)) {
    while (run.length >= fence.length) fence += '`'
  }
  return `${fence}${info}\n${body}${body.endsWith('\n') ? '' : '\n'}${fence}`
}

const markdown = (value: string): ToolContent => ({ type: 'markdown', markdown: toLf(value) })

function grepTitle(input: Input): string {
  let label = 'grep'
  if (input['-i']) label += ' -i'
  if (input['-n']) label += ' -n'
  for (const flag of ['-A', '-B', '-C']) {
    if (input[flag] !== undefined) label += ` ${flag} ${String(input[flag])}`
  }
  if (input.output_mode === 'files_with_matches') label += ' -l'
  else if (input.output_mode === 'count') label += ' -c'
  if (input.head_limit !== undefined) label += ` | head -${String(input.head_limit)}`
  if (text(input.glob)) label += ` --include="${String(input.glob)}"`
  if (text(input.type)) label += ` --type=${String(input.type)}`
  if (input.multiline) label += ' -P'
  if (text(input.pattern)) label += ` "${String(input.pattern)}"`
  if (text(input.path)) label += ` ${String(input.path)}`
  return label
}

/** AskUserQuestion's questions, or null when its input holds none that can be answered. */
export function askedQuestions(raw: unknown): AskedQuestion[] | null {
  const questions = asInput(raw).questions
  if (!Array.isArray(questions) || questions.length === 0) return null
  const asked: AskedQuestion[] = []
  for (const item of questions) {
    const fields = asInput(item)
    const question = text(fields.question)
    const options = Array.isArray(fields.options)
      ? fields.options
          .map((option) => asInput(option))
          .filter((option) => text(option.label))
          .map((option) => ({
            label: String(option.label),
            description: text(option.description) ?? '',
          }))
      : []
    if (!question || options.length === 0) return null
    asked.push({
      question,
      header: text(fields.header) ?? '',
      multiSelect: fields.multiSelect === true,
      options,
    })
  }
  return asked
}

/** What a tool call shows from its input. */
export function toolView(name: string, raw: unknown, cwd: string): ToolView {
  const input = asInput(raw)
  const view = (
    title: string,
    toolKind: ToolKind,
    extra: Partial<Omit<ToolView, 'title' | 'toolKind'>> = {},
  ): ToolView => ({ title, toolKind, locations: [], content: [], ...extra })
  const file = text(input.file_path) ?? text(input.path)
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return view(text(input.command) ?? 'Terminal', 'execute')
    case 'Read': {
      const offset = typeof input.offset === 'number' ? input.offset : null
      const limit = typeof input.limit === 'number' && input.limit > 0 ? input.limit : null
      const range =
        limit !== null
          ? ` (${offset ?? 1} - ${(offset ?? 1) + limit - 1})`
          : offset
            ? ` (from line ${offset})`
            : ''
      return view(`Read ${file ? displayPath(file, cwd) : 'File'}${range}`, 'read', {
        locations: file ? [{ path: file, line: offset ?? 1 }] : [],
      })
    }
    case 'Write': {
      const content = text(input.content) ?? text(input.file_text) ?? ''
      return view(file ? `Write ${displayPath(file, cwd)}` : 'Write', 'edit', {
        locations: uniqueLocations([text(input.file_path), text(input.path)]),
        content: file
          ? [
              {
                type: 'diff',
                path: file,
                oldText: null,
                newText: crlfToLf(content),
                beforeUnknown: true,
              },
            ]
          : [],
      })
    }
    case 'Edit': {
      const rawOld = typeof input.old_string === 'string' ? input.old_string : ''
      const oldText = crlfToLf(rawOld)
      const newText = typeof input.new_string === 'string' ? crlfToLf(input.new_string) : ''
      const oldEol = encodeOldEol(rawOld)
      return view(file ? `Edit ${displayPath(file, cwd)}` : 'Edit', 'edit', {
        locations: uniqueLocations([text(input.file_path), text(input.path)]),
        content: file
          ? [{ type: 'diff', path: file, oldText, newText, ...(oldEol ? { oldEol } : {}) }]
          : [],
      })
    }
    case 'MultiEdit': {
      const edits = Array.isArray(input.edits) ? input.edits : []
      const content: ToolContent[] = file
        ? edits.flatMap((item): ToolContent[] => {
            const edit = asInput(item)
            if (typeof edit.old_string !== 'string' || typeof edit.new_string !== 'string') {
              return []
            }
            const oldEol = encodeOldEol(edit.old_string)
            return [
              {
                type: 'diff',
                path: file,
                oldText: crlfToLf(edit.old_string),
                newText: crlfToLf(edit.new_string),
                ...(oldEol ? { oldEol } : {}),
              },
            ]
          })
        : []
      return view(file ? `Edit ${displayPath(file, cwd)}` : 'Edit', 'edit', {
        locations: uniqueLocations([text(input.file_path), text(input.path)]),
        content,
      })
    }
    case 'NotebookEdit': {
      const notebook = text(input.notebook_path)
      return view(notebook ? `Edit ${displayPath(notebook, cwd)}` : 'Edit notebook', 'edit', {
        locations: uniqueLocations([notebook, text(input.file_path), text(input.path)]),
      })
    }
    case 'Glob': {
      let label = 'Find'
      if (text(input.path)) label += ` \`${String(input.path)}\``
      if (text(input.pattern)) label += ` \`${String(input.pattern)}\``
      return view(label, 'search', {
        locations: text(input.path) ? [{ path: String(input.path) }] : [],
      })
    }
    case 'Grep':
      return view(grepTitle(input), 'search')
    case 'WebFetch':
      return view(text(input.url) ? `Fetch ${String(input.url)}` : 'Fetch', 'fetch', {
        content: text(input.prompt) ? [markdown(String(input.prompt))] : [],
      })
    case 'WebSearch':
      return view(text(input.query) ? `Search "${String(input.query)}"` : 'Web search', 'fetch')
    case 'Agent':
    case 'Task':
      return view(text(input.description) ?? 'Task', 'think', {
        content: text(input.prompt) ? [markdown(String(input.prompt))] : [],
      })
    case 'ExitPlanMode':
      return view('Approve Plan', 'switch_mode', {
        content: text(input.plan) ? [markdown(String(input.plan))] : [],
      })
    case 'EnterPlanMode':
      return view('Plan', 'switch_mode')
    case 'AskUserQuestion': {
      const first = askedQuestions(input)?.[0]
      return first
        ? view(first.header || first.question, 'other', { question: first.question })
        : view('Question', 'other')
    }
    case 'Skill':
      return view(text(input.skill) ? `Load skill: ${String(input.skill)}` : 'Load skill', 'other')
    default:
      return view(name || 'Tool', 'other')
  }
}

/** The tools whose calls show as the session's plan instead of as tool calls. */
export const PLAN_TOOLS: ReadonlySet<string> = new Set([
  'TodoWrite',
  'TaskCreate',
  'TaskUpdate',
  'TaskList',
  'TaskGet',
])

/** The tools that start a subagent, which shows as a session of its own. */
export const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(['Agent', 'Task'])

function blockRef(block: ContentBlock): ContentRef | null {
  if (block.type !== 'image') return null
  const source = (block as { source?: { type?: string; media_type?: string; data?: string } })
    .source
  if (source?.type !== 'base64' || !source.media_type || !source.data) return null
  return { kind: 'image', mimeType: source.media_type, data: source.data }
}

/** The text and images of a tool result, as Claude Code sent them to the model. */
export function resultParts(result: ToolResultBlock): { text: string; refs: ContentRef[] } {
  const { content } = result
  if (typeof content === 'string') return { text: content, refs: [] }
  if (!Array.isArray(content)) return { text: '', refs: [] }
  const texts: string[] = []
  const refs: ContentRef[] = []
  for (const block of content) {
    if (block.type === 'text') texts.push((block as { text: string }).text)
    else {
      const ref = blockRef(block)
      if (ref) refs.push(ref)
    }
  }
  return { text: texts.join('\n'), refs }
}

const REMINDER = /\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*/g

/**
 * What a finished tool call shows: its output, from the structured result where Claude Code
 * gives one, else from the text it sent the model. Null keeps what the call showed.
 */
export function resultContent(
  name: string,
  result: ToolResultBlock,
  structured: unknown,
  before: readonly ToolContent[],
): ToolContent[] | null {
  const { text: raw, refs } = resultParts(result)
  const error = result.is_error === true
  const body = toLf(raw.replace(REMINDER, '\n')).trim()
  const images: ToolContent[] = refs.map((ref) => ({ type: 'ref', ref }))
  const shaped = asInput(structured)
  if (name === 'Bash' || name === 'PowerShell') {
    let output = body
    if (typeof shaped.stdout === 'string' && typeof shaped.stderr === 'string') {
      output = [shaped.stdout, shaped.stderr].filter(Boolean).join('\n')
      if (shaped.interrupted === true) {
        output = [output, '[Command was aborted before completion]'].filter(Boolean).join('\n')
      }
    }
    output = toLf(output).replace(/\n+$/, '')
    return [...(output ? [markdown(fenced(output, 'console'))] : []), ...images]
  }
  if (error) {
    const shown = [...(body ? [markdown(fenced(body))] : []), ...images]
    // A plan sent back stays the first Markdown, the plan the next one is compared with.
    return name === 'ExitPlanMode' ? [...before, ...shown] : shown
  }
  switch (name) {
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return null
    case 'Write': {
      const original = shaped.originalFile
      if (typeof original === 'string') {
        const oldEol = encodeOldEol(original)
        return before.map((item) => {
          if (item.type !== 'diff') return item
          const next = {
            ...item,
            oldText: crlfToLf(original),
            ...(oldEol ? { oldEol } : {}),
          }
          delete next.beforeUnknown
          return next
        })
      }
      if (shaped.type === 'create') {
        return before.map((item) => {
          if (item.type !== 'diff') return item
          const next = { ...item, oldText: null }
          delete next.beforeUnknown
          return next
        })
      }
      return null
    }
    case 'ExitPlanMode':
    case 'EnterPlanMode':
      return null
    case 'Read': {
      const file = asInput(shaped.file)
      if (shaped.type === 'text' && typeof file.content === 'string' && file.content !== '') {
        const start = typeof file.startLine === 'number' ? file.startLine : 1
        const numbered = toLf(file.content)
          .replace(/\n$/, '')
          .split('\n')
          .map((line, i) => `${start + i}\t${line}`)
          .join('\n')
        return [markdown(fenced(numbered)), ...images]
      }
      return [...(body ? [markdown(fenced(body))] : []), ...images]
    }
    case 'Agent':
    case 'Task': {
      const report = shaped.content
      if (shaped.status === 'completed' && Array.isArray(report) && report.length > 0) {
        const texts = report.flatMap((block: unknown) =>
          typeof block === 'object' && block !== null && (block as ContentBlock).type === 'text'
            ? [(block as { text: string }).text]
            : [],
        )
        if (texts.length > 0) return [markdown(texts.join('\n\n'))]
      }
      return [...(body ? [markdown(body)] : []), ...images]
    }
    default:
      return [...(body ? [markdown(body)] : []), ...images]
  }
}

/** The tool the turn's own work keeps running after its call ended. */
export function startsBackgroundWork(name: string, input: unknown): boolean {
  const fields = asInput(input)
  if (name === 'Monitor') return true
  return fields.run_in_background === true && typeof fields.command === 'string'
}
