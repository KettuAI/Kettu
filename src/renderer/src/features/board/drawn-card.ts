// What the board needs to know of a card a theme draws.

/**
 * How high a drawn card is with all of its rows, and how much of that is around them. The body is
 * measured by what is in it, so a limit on its height does not feed back into the measure.
 */
export function drawnCardHeights(
  card: HTMLElement,
  content: HTMLElement | null | undefined,
): { natural: number; around: number } {
  const height = card.offsetHeight
  const fold = card.querySelector<HTMLElement>('.kb-sec-fold')
  const body = card.querySelector<HTMLElement>('.kb-sec-body')
  const around = height - (fold?.offsetHeight ?? 0)
  if (card.dataset.open === undefined || !body || !content) return { natural: height, around }
  const { paddingTop, paddingBottom } = getComputedStyle(body)
  const padding = (Number.parseFloat(paddingTop) || 0) + (Number.parseFloat(paddingBottom) || 0)
  return { natural: Math.ceil(around + padding + content.scrollHeight), around: Math.ceil(around) }
}
