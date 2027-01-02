// What the window of a tab puts into its session's composer, which is in another window.

/** A file or a folder mentioned in the composer, attached as a chosen mention attaches it. */
export interface MentionedFile {
  path: string
  folder: boolean
  /** How the composer names it, where its path alone does not tell. */
  name?: string
}

export type ComposerContent =
  /** At the end of what the composer holds. */
  | { kind: 'text'; text: string }
  /** A block of its own. */
  | { kind: 'quote'; text: string }
  /** `text` stands for the mentions when they name more than files, such as some of their lines. */
  | { kind: 'files'; projectPath: string; files: MentionedFile[]; text?: string }
  /** An artifact, attached as a reference. */
  | { kind: 'artifact'; id: string }
  /** A part of a side chat, as a chip: an answer or a passage, or its summary and the whole. */
  | {
      kind: 'side'
      text: string
      name: string
      what: 'passage' | 'answer' | 'summary'
      other?: string
    }

/** A terminal's whole scrollback may be quoted, and a page cannot send on more than that. */
const TEXT_LIMIT = 1_000_000
const PATH_LIMIT = 8192
const FILES_LIMIT = 200
const NAME_LIMIT = 512
const SIDE_PARTS: readonly unknown[] = ['passage', 'answer', 'summary']

const isText = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value !== '' && value.length <= limit

function parseFile(value: unknown): MentionedFile | null {
  const { path, folder, name } = (value ?? {}) as Record<string, unknown>
  if (!isText(path, PATH_LIMIT)) return null
  return { path, folder: folder === true, ...(isText(name, PATH_LIMIT) ? { name } : {}) }
}

/** What a page sent for the composer, or null when it is nothing one takes. */
export function parseComposerContent(value: unknown): ComposerContent | null {
  if (typeof value !== 'object' || value === null) return null
  const from = value as Record<string, unknown>
  const text =
    typeof from['text'] === 'string' && from['text'] !== ''
      ? from['text'].slice(0, TEXT_LIMIT)
      : null
  switch (from['kind']) {
    case 'text':
    case 'quote':
      return text === null ? null : { kind: from['kind'], text }
    case 'files': {
      const { projectPath, files } = from
      if (!isText(projectPath, PATH_LIMIT) || !Array.isArray(files)) return null
      const named = files.slice(0, FILES_LIMIT).flatMap((file) => parseFile(file) ?? [])
      if (named.length === 0 && text === null) return null
      return { kind: 'files', projectPath, files: named, ...(text !== null ? { text } : {}) }
    }
    case 'artifact':
      return isText(from['id'], NAME_LIMIT) ? { kind: 'artifact', id: from['id'] } : null
    case 'side': {
      const { name, what, other } = from
      if (text === null || !isText(name, NAME_LIMIT) || !SIDE_PARTS.includes(what)) return null
      return {
        kind: 'side',
        text,
        name,
        what: what as 'passage' | 'answer' | 'summary',
        ...(isText(other, TEXT_LIMIT) ? { other } : {}),
      }
    }
    default:
      return null
  }
}
