// Which logs could not be read, so that a scan, which starts whenever any log changes, does not read
// the same bytes to the same end each time. Kept in memory: a restart tries them all again.

import { stat } from 'node:fs/promises'
import { TooLargeError } from './lines'

const FIRST_PAUSE_MS = 30_000
const LONGEST_PAUSE_MS = 60 * 60_000

/** What tells that a file is as it was; a database's may come from its WAL and has no inode. */
export interface FileStamp {
  readonly size: number | bigint
  readonly mtimeNs: bigint
  readonly ino?: bigint
}

interface Failure {
  stamp: string
  error: unknown
  tries: number
  until: number
}

const stampOf = ({ size, mtimeNs, ino }: FileStamp): string => `${size}:${mtimeNs}:${ino ?? ''}`

export class FailedReads {
  private readonly failures = new Map<string, Failure>()

  constructor(private readonly now: () => number = Date.now) {}

  /** Whether the file is the one that failed and is not to be read again yet. */
  waits(file: string, stamp: FileStamp): boolean {
    return this.waiting(file, stamp) !== null
  }

  /** Throws what reading the file threw, while it is not to be read again yet. */
  recall(file: string, stamp: FileStamp): void {
    const failure = this.waiting(file, stamp)
    if (failure) throw failure.error
  }

  /**
   * Notes that reading the file failed. One that is too large waits until it changes. Any other is
   * tried at the next scan, since an agent often only just holds it, and then with growing pauses.
   */
  async add(file: string, error: unknown, stamp?: FileStamp): Promise<void> {
    const known = this.failures.get(file)
    // It was not read this time: `recall` threw it.
    if (known?.error === error) return
    const seen = stamp ?? (await stat(file, { bigint: true }).catch(() => null))
    if (!seen) return
    const key = stampOf(seen)
    const tries = known?.stamp === key ? known.tries + 1 : 1
    const pause = Math.min(FIRST_PAUSE_MS * 2 ** (tries - 2), LONGEST_PAUSE_MS)
    const until =
      error instanceof TooLargeError ? Infinity : tries === 1 ? this.now() : this.now() + pause
    this.failures.set(file, { stamp: key, error, tries, until })
  }

  private waiting(file: string, stamp: FileStamp): Failure | null {
    const failure = this.failures.get(file)
    if (!failure) return null
    if (failure.stamp !== stampOf(stamp)) {
      this.failures.delete(file)
      return null
    }
    return this.now() < failure.until ? failure : null
  }
}
