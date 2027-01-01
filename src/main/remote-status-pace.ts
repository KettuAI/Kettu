// When each report of remote access goes out, to the windows or to the devices. Its round trips and
// byte counters move all the time, with every ping and every message, this one included. A report in
// which nothing else changed waits for up to a minute, unless somebody reads the numbers now; any
// other goes out at once.

import type { HostAdminEvent } from '@shared/remote/host-admin'
import { STATUS_LIVE_MS, type RemoteStatus } from '@shared/remote/status'

/** The longest a report waits in which only numbers changed. */
const NUMBERS_MS = 60_000

/** The fields that move by themselves. Turning from null to a number, or back, is a change like any. */
const NUMBERS: ReadonlySet<string> = new Set([
  'rtt',
  'p2pRtt',
  'relayRtt',
  'bytesIn',
  'bytesOut',
  'dataBytesIn',
  'dataBytesOut',
])

type StatusEvent = Extract<HostAdminEvent, { type: 'remote.changed' }>

export class RemoteStatusPace {
  /** The newest report, its numbers put at zero, and those numbers. */
  private shape = ''
  private numbers = ''
  /** The newest report, while not everyone has it. */
  private held: RemoteStatus | null = null
  /** Runs for NUMBERS_MS from each report everyone got. */
  private wait: NodeJS.Timeout | null = null
  /** Who reads the numbers now, each until its time is up; null is everyone. */
  private readonly readers = new Map<string | null, NodeJS.Timeout>()

  /** `send` tells `reader`, or everyone when it is null. */
  constructor(private readonly send: (event: StatusEvent, reader: string | null) => void) {}

  /** Takes the newest report. Returns whether it says more than new numbers. */
  changed(status: RemoteStatus): boolean {
    const found: number[] = []
    const shape = JSON.stringify(status, (key, value: unknown) => {
      if (typeof value !== 'number' || !NUMBERS.has(key)) return value
      found.push(value)
      return 0
    })
    const numbers = found.join()
    // Until remote access runs, the same report again says that another try failed as well.
    const news = shape !== this.shape || status.state !== 'on'
    if (!news && numbers === this.numbers) return false
    this.shape = shape
    this.numbers = numbers
    if (news || !this.wait || this.readers.has(null)) {
      this.tellAll(status)
    } else {
      this.held = status
      for (const reader of this.readers.keys()) this.tell(status, reader)
    }
    return news
  }

  /** `reader`, or everyone when it is null, hears new numbers at once for STATUS_LIVE_MS. */
  read(reader: string | null): void {
    const reading = this.readers.get(reader)
    clearTimeout(reading)
    const until = setTimeout(() => this.readers.delete(reader), STATUS_LIVE_MS)
    until.unref()
    this.readers.set(reader, until)
    if (reading || !this.held) return
    if (reader === null) this.tellAll(this.held)
    else this.tell(this.held, reader)
  }

  private tellAll(status: RemoteStatus): void {
    this.held = null
    if (this.wait) clearTimeout(this.wait)
    this.wait = setTimeout(() => {
      this.wait = null
      if (this.held) this.tellAll(this.held)
    }, NUMBERS_MS)
    this.wait.unref()
    this.tell(status, null)
  }

  private tell(status: RemoteStatus, reader: string | null): void {
    this.send({ type: 'remote.changed', status }, reader)
  }
}
