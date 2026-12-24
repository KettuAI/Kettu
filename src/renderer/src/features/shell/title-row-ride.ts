import { useToolbarStore } from './toolbar-model'

export interface TitleRowRide {
  /** Takes everything back to its own place, and says how much of the way to shown it had come. */
  stop: () => number
}

/** The first thing in a head after the corner's room, which its title is in or starts with. */
function leadOf(head: Element): HTMLElement | null {
  const space = head.querySelector(':scope > [data-corner-space]')
  const lead = space ? space.nextElementSibling : head.firstElementChild
  return lead instanceof HTMLElement ? lead : null
}

/**
 * While the sidebar slides, takes the corner's right group and the title after it along: hiding,
 * they close up to the left group, and showing, they go back to the sidebar's edge. Both are laid
 * out where they end at once, so every frame holds them back by what is left of the way. That comes
 * from the main card's real edge, as an animation of their own would drift from the columns' glide.
 *
 * `edge` is where the card's left edge ends, and `from` how much of the way to shown a slide that
 * this one interrupts had come.
 */
export function rideTitleRow(
  app: HTMLElement,
  box: HTMLElement,
  { edge, hiding, from }: { edge: number; hiding: boolean; from: number | null },
): TitleRowRide {
  const travel = useToolbarStore.getState().cornerTravel
  if (travel <= 0) return { stop: () => (hiding ? 0 : 1) }

  const group = app.querySelector<HTMLElement>(':scope > .ui-as-corner > .kettu-side-head-actions')
  const end = hiding ? 0 : 1
  const start = from ?? 1 - end
  let shown = start
  let leads: { lead: HTMLElement; margin: number }[] = []
  const opened = new Set<HTMLElement>()

  const letGo = (): void => {
    for (const { lead } of leads) lead.style.marginLeft = ''
    leads = []
  }
  // Again when a page or a session comes up on the way, with a head of its own.
  const find = (): void => {
    if (leads.length > 0 && leads.every(({ lead }) => lead.isConnected)) return
    letGo()
    for (const head of box.querySelectorAll('[data-corner-head]')) {
      const lead = leadOf(head)
      if (!lead) continue
      leads.push({ lead, margin: parseFloat(getComputedStyle(lead).marginLeft) || 0 })
      if (hiding) continue
      // Showing, the title starts left of its sheet, which has its final place already.
      for (let at = head.parentElement; at && at !== box; at = at.parentElement) {
        if (getComputedStyle(at).overflowX === 'visible') continue
        at.dataset.titleRides = ''
        opened.add(at)
      }
    }
  }
  const place = (next: number): void => {
    shown = next
    const by = (shown - end) * travel
    if (group) group.style.translate = `${by}px`
    // A margin, not a transform: what follows the title keeps its distance, and a long title
    // shortens instead of lying over the head's buttons.
    for (const { lead, margin } of leads) lead.style.marginLeft = `${margin + by}px`
  }

  let origin: number | null = null
  const follow = (): void => {
    // eslint-disable-next-line kettu/one-beat -- keeps up with the sidebar's slide, then is stopped
    frame = requestAnimationFrame(follow)
    const left = box.getBoundingClientRect().left - app.getBoundingClientRect().left
    origin ??= left
    const rest = origin === edge ? 0 : (edge - left) / (edge - origin)
    find()
    place(end + (start - end) * Math.min(1, Math.max(0, rest)))
  }
  find()
  place(start)
  let frame = requestAnimationFrame(follow)

  return {
    stop: () => {
      cancelAnimationFrame(frame)
      if (group) group.style.translate = ''
      letGo()
      for (const el of opened) delete el.dataset.titleRides
      return shown
    },
  }
}
