// Who gave a Claude Code session its stored title. The SDK reports a title the model wrote and one
// the user gave in the same field, so the files beside the session say which it is.

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { titleWithoutAhead } from '../session-updates'
import { transcriptRecords, type TranscriptRecord } from './rewind'

const RENAME_COMMAND = '<command-name>/rename</command-name>'
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/
const RENAME_ANSWER =
  /^<local-command-stdout>Session renamed to: ([\s\S]*?)<\/local-command-stdout>/
/** What Claude Code may add to the answer after the name. */
const ANSWER_NOTE = / \((?:run with --debug|a newer rename)[\s\S]*$/

const cleaned = (title: string): string => titleWithoutAhead(title).replace(/\s+/g, ' ').trim()

/** The text of a record the user's own command left; null for any other. */
function commandText(record: TranscriptRecord): string | null {
  if (record.isSidechain === true) return null
  if (record.type !== 'user' && record.subtype !== 'local_command') return null
  const message = record.message as { content?: unknown } | undefined
  const content = message?.content ?? record.content
  return typeof content === 'string' ? content.trim() : null
}

/** Whether a transcript holds a `/rename` that gave `title`. */
export function renamedInTranscript(text: string, title: string): boolean {
  const wanted = cleaned(title)
  if (wanted === '') return false
  // Transcripts are long and renames rare, so only the lines that can hold one are parsed.
  const lines = text
    .split('\n')
    .filter((line) => line.includes('/rename') || line.includes('Session renamed to: '))
  return transcriptRecords(lines.join('\n')).some((record) => {
    const said = commandText(record)
    if (said === null) return false
    const answer = RENAME_ANSWER.exec(said)?.[1]
    if (answer !== undefined) {
      return cleaned(answer) === wanted || cleaned(answer.replace(ANSWER_NOTE, '')) === wanted
    }
    if (!said.startsWith('<command-') || !said.includes(RENAME_COMMAND)) return false
    return cleaned(COMMAND_ARGS.exec(said)?.[1] ?? '') === wanted
  })
}

/**
 * Who Claude Code noted as the giver of `title` in the `custom-title.json` it keeps in the
 * session's folder; null when it noted none, or another title since.
 */
async function notedBy(transcript: string, title: string): Promise<string | null> {
  const folder = path.join(path.dirname(transcript), path.basename(transcript, '.jsonl'))
  try {
    const noted = JSON.parse(await readFile(path.join(folder, 'custom-title.json'), 'utf8')) as {
      customTitle?: unknown
      by?: unknown
    } | null
    if (typeof noted?.customTitle !== 'string' || typeof noted.by !== 'string') return null
    return cleaned(noted.customTitle) === cleaned(title) ? noted.by : null
  } catch {
    return null
  }
}

/**
 * Whether the user gave a session `title` with `/rename`. A title of unknown origin is not taken
 * for the user's; one the model wrote, or Kettu stored, never is.
 */
export async function titleGivenByUser(transcript: string, title: string): Promise<boolean> {
  const by = await notedBy(transcript, title)
  if (by !== null) return by === 'user' || by === 'command'
  return renamedInTranscript(await readFile(transcript, 'utf8'), title)
}
