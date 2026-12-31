// What a step and a whole task brought about, in one line: the first sentences of the report that
// handed it in, as plain text.

import { cutText } from '@shared/whole-text'
import { doneSteps, type TaskStepSummary } from '@shared/workflow'
import { t } from '../i18n'
import type { RoundRecord, TaskRecord } from './model'

const DID_CHARS = 80
const RESULT_CHARS = 200
/** The first sentences are near the start of a report, however long it is. */
const READ_CHARS = 2_000

let sentences: Intl.Segmenter | undefined

const ITEM = /^\s*(?:>\s*)*(?:(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?)/
// A heading, or a line that only introduces what is under it.
const TITLE =
  /^\s*#{1,6}\s|^\s*(?:\*\*|__)[^*_]{1,80}(?:\*\*|__)\s*[:：]?\s*$|[:：]\s*(?:\*\*|__)?\s*$/
const NO_TEXT = /^\s*(?:\||<!--|(?:[-*_]\s*){3,}$)/

function plain(line: string): string {
  return line
    .replace(ITEM, '')
    .replace(/^\s*(?:>\s*)+/, '')
    .replace(/^\s*#{1,6}\s+/, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<(https?:[^>\s]+)>/g, '$1')
    .replace(/(\*\*|__|~~)(?=\S)(.+?)\1/g, '$2')
    .replace(/(?<![\w*])\*(?=\S)([^*]+)\*(?![\w*])/g, '$1')
    .replace(/(?<![\w_])_(?=\S)([^_]+)_(?![\w_])/g, '$1')
    .replace(/`+([^`]+)`+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

/** The first paragraph or list item that says something; a title only when there is no other. */
function firstBlock(markdown: string): string {
  const text = cutText(markdown, READ_CHARS).replace(
    /^\s*(```|~~~)[^]*?(?:^\s*\1.*$|$(?![^]))/gm,
    '',
  )
  let title = ''
  let block = ''
  for (const line of text.split('\n')) {
    const words = NO_TEXT.test(line) ? '' : plain(line)
    if (block && (!words || ITEM.test(line) || TITLE.test(line))) break
    if (!words) continue
    if (!block && TITLE.test(line)) title ||= words.replace(/[:：]$/, '')
    else block += block ? ` ${words}` : words
  }
  return block || title
}

function firstSentences(markdown: string | null, most: number, chars: number): string | null {
  const block = firstBlock(markdown ?? '')
  sentences ??= new Intl.Segmenter('en', { granularity: 'sentence' })
  let text = ''
  let taken = 0
  for (const { segment } of sentences.segment(block)) {
    if (taken === most || (taken > 0 && (text + segment).trimEnd().length > chars)) break
    text += segment
    taken += 1
  }
  text = text.trim()
  if (text.length > chars) text = `${cutText(text, chars - 1).trimEnd()}…`
  return text || null
}

function handedIn(round: RoundRecord | undefined, most: number, chars: number): string | null {
  if (!round) return null
  return (
    firstSentences(round.note, most, chars) ??
    firstSentences(round.document?.title ?? null, most, chars)
  )
}

/** One full stop at the end, not the last dot of an ellipsis. */
const FULL_STOP = /(?<![.。])[.。]$/

/** What a step's latest finished round did, as a line of a list: without its full stop. */
export function didOf(rounds: readonly RoundRecord[]): string | null {
  const sentence = handedIn(
    rounds.findLast((round) => round.state === 'done'),
    1,
    DID_CHARS,
  )
  return sentence?.replace(FULL_STOP, '').trimEnd() || null
}

/** What came out of a task that ended as done: what its last finished agent handed in. */
export function resultOf(task: TaskRecord): string | null {
  if (task.status !== 'done') return null
  const last = task.rounds
    .filter((round) => round.state === 'done' && round.by !== null)
    .reduce<RoundRecord | undefined>(
      (latest, round) => ((round.endedAt ?? 0) >= (latest?.endedAt ?? 0) ? round : latest),
      undefined,
    )
  return handedIn(last, 2, RESULT_CHARS)
}

/** What the notice of a task that ended says under its title: how many steps are really done. */
export function endedBody(workflow: string, steps: readonly TaskStepSummary[]): string {
  const count = doneSteps(steps)
  return count > 0 ? t('tasks.endedBody', { workflow, count }) : workflow
}
