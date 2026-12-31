/**
 * For the heading over a composer in the middle of its page (`.kettu-mid`): keeps its height on the
 * page as `--mid-lead`, so the page can leave the same room under the composer.
 */
export function measureLead(heading: HTMLElement | null): (() => void) | undefined {
  const page = heading?.closest<HTMLElement>('.kettu-mid')
  if (!heading || !page) return
  const write = () => page.style.setProperty('--mid-lead', `${heading.offsetHeight}px`)
  write()
  const sizes = new ResizeObserver(write)
  sizes.observe(heading)
  return () => sizes.disconnect()
}
