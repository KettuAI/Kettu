// What a window asks for first, while the host still starts (early-port.ts), is answered from the
// stores that are loaded by then. The Bots and the workflow tasks are not, and two things in these
// answers depend on them: when a project was last worked in, and whether a Bot's work shows as
// unread. What turns out different once they are loaded follows as the events that tell of any
// change.

import type { Project, SessionSummary } from '@shared/agent-host'
import { snapshotSummaryForDiff } from '../sessions/summary-diff'

/** How long the projects wait for their repositories, without which they would be drawn twice. */
const SCAN_WAIT_MS = 50

export interface FirstRequestsHost {
  projects(): {
    scan(): Promise<void>
    listScanned(waitMs?: number): Promise<Project[]>
    refreshActivity(): void
  }
  sessions(): { summariesTold(told: readonly SessionSummary[]): void }
}

export class FirstRequests {
  private readonly start = Promise.withResolvers<void>()
  private over = false
  private projectsTold = false
  private told: SessionSummary[] = []

  constructor(private readonly host: FirstRequestsHost) {}

  /** A window may ask from now on. Most scans are over by the time it does. */
  open(): void {
    // One that fails is made again for the list, which then tells of it.
    void this.host
      .projects()
      .scan()
      .catch(() => {})
  }

  /** What a request that needs all of the host waits for; null once the start is over. */
  waiting(): Promise<void> | null {
    return this.over ? null : this.start.promise
  }

  /** The projects; while the host starts, those not scanned yet follow with their repositories. */
  projects(): Promise<Project[]> {
    if (this.over) return this.host.projects().listScanned()
    this.projectsTold = true
    return this.host.projects().listScanned(SCAN_WAIT_MS)
  }

  /** Notes what a list of the sessions says while the host starts. */
  listed(summaries: SessionSummary[]): SessionSummary[] {
    if (!this.over) this.told = this.told.concat(summaries.map(snapshotSummaryForDiff))
    return summaries
  }

  /** The start is over; `loaded` resolves with the Bots and tasks, which may take longer. */
  started(loaded: Promise<unknown>): void {
    this.over = true
    this.start.resolve()
    void loaded.then(() => {
      if (this.projectsTold) this.host.projects().refreshActivity()
      this.host.sessions().summariesTold(this.told)
      this.told = []
    })
  }
}
