// The folded parts of the Markdown preview that find opens to show a match.

/** The closed or open `<details>` that hide `node` while closed, outermost first. */
function foldsAround(node: Node, root: Element): HTMLDetailsElement[] {
  const folds: HTMLDetailsElement[] = []
  let within: Node = node
  for (let cur = node.parentNode; cur && cur !== root; cur = cur.parentNode) {
    if (cur instanceof HTMLDetailsElement) {
      // The first summary stays in view while its fold is closed.
      const summary = [...cur.children].find((child) => child.tagName === 'SUMMARY')
      if (within !== summary) folds.unshift(cur)
    }
    within = cur
  }
  return folds
}

/**
 * Opens what hides the current match, at every level, and folds it again once find moves on. What
 * the user opens or closes meanwhile is theirs, and stays as they left it.
 */
export class FindFolds {
  private opened = new Set<HTMLDetailsElement>()
  private dismissed = new WeakSet<HTMLDetailsElement>()

  /**
   * Shows `range`, or nothing for null. With `keepDismissed`, for a search that only ran again, a
   * fold the user closed over the match stays closed.
   */
  show(range: Range | null, root: Element, keepDismissed = false): void {
    const needed = new Set(
      range
        ? [...foldsAround(range.startContainer, root), ...foldsAround(range.endContainer, root)]
        : [],
    )
    for (const fold of this.opened) {
      if (needed.has(fold)) continue
      fold.open = false
      this.opened.delete(fold)
    }
    for (const fold of needed) {
      if (fold.open || (keepDismissed && this.dismissed.has(fold))) continue
      fold.open = true
      this.opened.add(fold)
    }
  }

  /** Folds everything find opened. */
  restore(): void {
    for (const fold of this.opened) fold.open = false
    this.opened.clear()
    this.dismissed = new WeakSet()
  }

  /** A click in the preview, which the keyboard's toggle of a summary is too. */
  readonly onClick = (event: Event): void => {
    const summary = event.target instanceof Element ? event.target.closest('summary') : null
    const fold = summary?.parentElement
    if (!(fold instanceof HTMLDetailsElement)) return
    this.opened.delete(fold)
    // The click toggles the fold after this handler.
    if (fold.open) this.dismissed.add(fold)
    else this.dismissed.delete(fold)
  }
}
