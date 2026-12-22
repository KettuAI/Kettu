const MARKERS = ['(Recommended)', '（推荐）', '(推荐)']

/** An answer's name without the mark agents put before or after the one they recommend. */
export function splitRecommended(raw: string): { label: string; recommended: boolean } {
  const label = raw.trim()
  for (const marker of MARKERS) {
    const rest = label.startsWith(marker)
      ? label.slice(marker.length).trim()
      : label.endsWith(marker)
        ? label.slice(0, -marker.length).trim()
        : ''
    if (rest !== '') return { label: rest, recommended: true }
  }
  return { label, recommended: false }
}
