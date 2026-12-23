// What has to be cleaned up when a page goes away. Each page has one `destroyed` listener, here,
// however much is started for it; what ends before the page does leaves again.

/** The part of Electron's WebContents this uses. */
export interface CleanupPage {
  isDestroyed?(): boolean
  once(event: 'destroyed', listener: () => void): unknown
  off(event: 'destroyed', listener: () => void): unknown
}

interface PageEntry {
  cleanups: Set<() => void>
  listener: () => void
}

const pages = new WeakMap<CleanupPage, PageEntry>()

/**
 * Runs `cleanup` once `page` is destroyed, or now if it already is. The answer takes it off again:
 * whatever starts per action calls it when that action ends.
 */
export function onPageGone(page: CleanupPage, cleanup: () => void): () => void {
  if (page.isDestroyed?.()) {
    cleanup()
    return () => {}
  }
  const entry = pages.get(page) ?? watch(page)
  // A function of its own, so the same cleanup given twice counts twice.
  const run = (): void => cleanup()
  entry.cleanups.add(run)
  return () => {
    if (!entry.cleanups.delete(run) || entry.cleanups.size > 0) return
    if (pages.get(page) !== entry) return
    pages.delete(page)
    page.off('destroyed', entry.listener)
  }
}

function watch(page: CleanupPage): PageEntry {
  const cleanups = new Set<() => void>()
  const listener = (): void => {
    pages.delete(page)
    const errors: unknown[] = []
    for (const cleanup of cleanups) {
      cleanups.delete(cleanup)
      try {
        cleanup()
      } catch (error) {
        // One that fails must not keep the others from running.
        errors.push(error)
      }
    }
    if (errors.length > 0) throw errors[0]
  }
  const entry: PageEntry = { cleanups, listener }
  pages.set(page, entry)
  page.once('destroyed', listener)
  return entry
}

/** What pages started, by id: each belongs to the page that started it and ends with that page. */
export class PageOwners<P extends CleanupPage> {
  private readonly owned = new Map<number, { page: P; leave: () => void }>()

  constructor(private readonly end: (id: number) => void) {}

  add(id: number, page: P): void {
    this.release(id)
    const entry = { page, leave: () => {} }
    this.owned.set(id, entry)
    entry.leave = onPageGone(page, () => {
      if (this.owned.get(id) !== entry) return
      this.owned.delete(id)
      this.end(id)
    })
  }

  owns(id: number, page: P): boolean {
    return this.owned.get(id)?.page === page
  }

  /** `id` is over, so its page has nothing left to end. */
  release(id: number): void {
    const entry = this.owned.get(id)
    if (!entry) return
    this.owned.delete(id)
    entry.leave()
  }
}

/** Closes `port` with `page`, and forgets it once either end closed it. */
export function closePortWithPage(
  page: CleanupPage,
  port: { on(event: 'close', listener: () => void): unknown; close(): void },
): void {
  const leave = onPageGone(page, () => port.close())
  port.on('close', leave)
}
