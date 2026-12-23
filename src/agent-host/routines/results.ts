// What a finished run says elsewhere: its first line where only a line fits, and all of it for the
// places that take a long text.

import { redactLogText } from '@shared/log/process-log'
import { markdownFirstLine } from '@shared/markdown-line'
import { RUN_OUTPUT_BYTES, type RoutineRun } from '@shared/routines'
import { t } from '../i18n'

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
