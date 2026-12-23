// What a finished run says elsewhere: its first line where only a line fits, and all of it for the
// places that take a long text.

import { redactLogText } from '@shared/log/process-log'
import { markdownFirstLine } from '@shared/markdown-line'
import { RUN_OUTPUT_BYTES, type RoutineRun } from '@shared/routines'
import { cutText } from '@shared/whole-text'
import { currentLocale, t } from '../i18n'

/** The most of a reason that is told without a session where the rest could be read. */
const UNSTARTED_REASON_CHARS = 1_000

type EndedRun = Pick<RoutineRun, 'status' | 'error'>

/** The line a notification shows of an ended run: what it found first, or why it failed. */
export function resultLine(run: EndedRun, output: string | null): string {
  if (run.status === 'succeeded') return markdownFirstLine(output ?? '') || t('routines.ended')
  const lines = (run.error?.message ?? '').split('\n').map((line) => line.trim())
  return lines.find((line) => line !== '') ?? t('routines.timedOut')
}

/**
 * All of what an ended run says: its answer, or the whole of its error. Secrets are masked as in
 * the log, before the cut, so that no half of one is left at the end; a cut text says so.
 */
export function fullResult(run: EndedRun, output: string | null): string {
  const text =
    run.status === 'succeeded'
      ? output?.trim() || t('routines.ended')
      : [run.error?.message, run.error?.detail].filter((part) => part?.trim()).join('\n\n') ||
        t('routines.timedOut')
  const masked = redactLogText(text)
  const cut = cutOutput(masked)
  return cut === null || cut === masked ? masked : `${cut}\n\n${t('routines.resultCut')}`
}

/** When a run without a session was to run, and why it did not: `reason`, already masked. */
export function unstartedText(
  run: Pick<RoutineRun, 'scheduledFor' | 'startedAt' | 'endedAt'>,
  reason: string,
): string {
  const why = cutText(reason, UNSTARTED_REASON_CHARS)
  const at = run.scheduledFor ?? run.startedAt ?? run.endedAt
  if (at === null) return why
  const time = new Intl.DateTimeFormat(currentLocale(), {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at)
  return `${t('routines.runAt', { time })}\n\n${why}`
}

/** A run keeps at most 64 KB of output, on a character boundary. */
export function cutOutput(output: string | null): string | null {
  if (output === null || output === '') return null
  if (Buffer.byteLength(output, 'utf8') <= RUN_OUTPUT_BYTES) return output
  let bytes = 0
  let cut = ''
  for (const char of output) {
    const size = Buffer.byteLength(char, 'utf8')
    if (bytes + size > RUN_OUTPUT_BYTES) break
    bytes += size
    cut += char
  }
  return cut
}
