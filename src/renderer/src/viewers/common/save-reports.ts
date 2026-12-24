// How a document's or a sheet's viewer tells the window that its edits save: with the edit that
// waits, or, for one too long for a save report, with that sent on its own.

import { createKeptSender } from '@shared/artifact-kept'
import { MESSAGE_BYTES } from '@shared/artifact-runtime/page-messages'

/** What a report may take of a message, leaving room for the message around it. */
export const REPORT_BYTES = MESSAGE_BYTES - 2_048

export function reportBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

/** `kept` is the edit not saved yet, null once nothing waits, left out where it is not known. */
export function createSaveReports<S extends { state: string }, K extends { cut?: number }>(
  report: (save: S & { t: 'save'; kept?: K | null }) => void,
  reportLong: (seq: number, kept: K) => void,
): (save: S, kept?: K | null) => void {
  const long = createKeptSender(reportLong)
  return (save, kept) => {
    if (kept) {
      const whole = { t: 'save' as const, ...save, kept }
      if (!long.active() && kept.cut === undefined && reportBytes(whole) <= REPORT_BYTES) {
        return report(whole)
      }
      // Before the state, so that the window has the edit once it hears that it did not save.
      long.send(kept, save.state !== 'editing')
      return report({ t: 'save', ...save })
    }
    if (save.state === 'saved') long.clear()
    report({ t: 'save', ...save, ...(kept === null && { kept }) })
  }
}
