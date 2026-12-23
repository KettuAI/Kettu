// What the find bars of a session and of a file share: where text breaks between blocks, and the
// painting of matches with the CSS Custom Highlight API.

/** Elements that end a line of text: a match never runs from one of them into the next. */
export const BLOCK_SELECTOR =
  'p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, tr, td, th, dt, dd, summary, figcaption, div, section, article, aside, header, footer'

export const highlightsSupported = (): boolean =>
  typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined'

interface Marks {
  others: readonly Range[]
  current: readonly Range[]
}

/**
 * The matches of every find bar open in the window. The browser keeps one highlight of a name per
 * document, so each bar's ranges are held apart here and painted together: two panes that find at
 * once keep their marks, and a bar that closes takes only its own away.
 */
export class FindHighlights {
  private readonly marks = new Map<object, Marks>()

  constructor(
    private readonly matchName: string,
    private readonly currentName: string,
  ) {}

  /** Paints `others` as found and `current` as the match stepped to, for the bar `by`. */
  set(by: object, others: readonly Range[], current: readonly Range[]): void {
    if (!highlightsSupported()) return
    if (others.length === 0 && current.length === 0) {
      this.clear(by)
      return
    }
    this.marks.set(by, { others, current })
    this.paint()
  }

  clear(by: object): void {
    if (this.marks.delete(by)) this.paint()
  }

  private paint(): void {
    const others = new Highlight()
    const current = new Highlight()
    for (const marks of this.marks.values()) {
      for (const range of marks.others) others.add(range)
      for (const range of marks.current) current.add(range)
    }
    if (others.size > 0) CSS.highlights.set(this.matchName, others)
    else CSS.highlights.delete(this.matchName)
    if (current.size > 0) CSS.highlights.set(this.currentName, current)
    else CSS.highlights.delete(this.currentName)
  }
}
