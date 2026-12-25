// Tracks whether any embedded diagram referenced by a published document or slide deck has
// changed since that page was last published. Legacy pages without a stored `diagramsDigest` are
// ignored so upgrading never flags old published pages as stale.

import type { ArtifactEmbeddedDiagramsResult } from '@shared/host-control'
import type { AutoStep } from './auto'
import type { PublishedPage } from './store'

export interface StaleDiagramEntry {
  digest: string
  changedAt: number
}

/** Returns `page` with its stored `diagramsDigest` set to `digest` or removed when empty/absent. */
export function withDiagramsDigest(page: PublishedPage, digest?: string): PublishedPage {
  const next: PublishedPage = { ...page }
  if (digest) next.diagramsDigest = digest
  else delete next.diagramsDigest
  return next
}

/** Whether an auto-update step needs to deploy because embedded diagrams changed on the same version. */
export function needsDiagramUpdate(page: PublishedPage, step: AutoStep): boolean {
  return (
    step.kind === 'update' &&
    step.diagramsDigest !== undefined &&
    page.diagramsDigest !== undefined &&
    page.diagramsDigest !== step.diagramsDigest
  )
}

/** Whether a previously skipped auto-publish step still matches the same version and diagram digest. */
export function isAutoStepSkipped(
  entry: { version: number; diagramsDigest?: string } | undefined,
  step: AutoStep,
): boolean {
  if (!entry || entry.version < step.version) return false
  const digest = step.kind === 'update' ? step.diagramsDigest : undefined
  return digest === undefined || entry.diagramsDigest === digest
}

export class DiagramStaleness {
  private readonly stale = new Map<string, StaleDiagramEntry>()
  private timer: NodeJS.Timeout | null = null
  private due = 0

  /** Whether any published page currently tracks an embedded diagram fingerprint. */
  hasTracked(pages: readonly PublishedPage[]): boolean {
    return pages.some((page) => Boolean(page.diagramsDigest))
  }

  /** Whether `page`'s embedded diagrams differ from the fingerprint baked when it was published. */
  isChanged(page: Pick<PublishedPage, 'id' | 'diagramsDigest'>): boolean {
    if (!page.diagramsDigest) return false
    const entry = this.stale.get(page.id)
    return entry !== undefined && entry.digest !== page.diagramsDigest
  }

  /** Current stale-diagram entries for auto-publish planning. */
  changes(): ReadonlyMap<string, StaleDiagramEntry> {
    return this.stale
  }

  /** Clears stale state for a page that was updated, republished, or taken down. */
  clear(id: string): boolean {
    return this.stale.delete(id)
  }

  /** Schedules a coalesced background diagram check after `delay` ms. */
  schedule(delay: number, now: number, run: () => Promise<void>): void {
    const nextDue = now + delay
    if (this.timer && this.due <= nextDue) return
    if (this.timer) clearTimeout(this.timer)
    this.due = nextDue
    this.timer = setTimeout(() => {
      this.timer = null
      void run()
    }, delay)
    this.timer.unref()
  }

  /**
   * Re-checks live diagram fingerprints for all tracked published pages. Returns true if the
   * user-visible `diagramsChanged` state changed for any page.
   */
  async refresh(input: {
    pages: readonly PublishedPage[]
    currentPage: (id: string) => PublishedPage | undefined
    embeddedDiagrams?: (
      id: string,
      version: number | null,
    ) => Promise<ArtifactEmbeddedDiagramsResult>
    now: () => number
  }): Promise<boolean> {
    const tracked = input.pages.filter((page) => Boolean(page.diagramsDigest))
    const trackedIds = new Set(tracked.map((page) => page.id))
    let changed = false

    for (const id of [...this.stale.keys()]) {
      if (!trackedIds.has(id)) {
        this.stale.delete(id)
        changed = true
      }
    }

    if (!input.embeddedDiagrams || tracked.length === 0) return changed

    for (const page of tracked) {
      let result: ArtifactEmbeddedDiagramsResult
      try {
        result = await input.embeddedDiagrams(page.id, page.version)
      } catch {
        continue
      }
      if (result.kind !== 'resolved') continue
      // Re-read the stored page after the await so an in-flight publish/update wins cleanly.
      const latest = input.currentPage(page.id)
      if (!latest?.diagramsDigest || latest.version !== page.version) continue

      const liveDigest = result.resolved.digest
      if (liveDigest === latest.diagramsDigest) {
        if (this.stale.delete(page.id)) changed = true
        continue
      }
      const prev = this.stale.get(page.id)
      const wasChanged = prev !== undefined && prev.digest !== latest.diagramsDigest
      if (!prev || prev.digest !== liveDigest) {
        this.stale.set(page.id, { digest: liveDigest, changedAt: input.now() })
        if (!wasChanged) changed = true
      }
    }

    return changed
  }
}
