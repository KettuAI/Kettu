import { useLayoutEffect, type RefObject } from 'react'

/** Whether what is in `root`, or in a row that holds something to fold, needs more room. */
const overflows = (root: HTMLElement, rows: ReadonlySet<Element>): boolean => {
  if (root.scrollWidth > root.clientWidth + 1) return true
  for (const row of rows) if (row.scrollWidth > row.clientWidth + 1) return true
  return false
}

function fold(root: HTMLElement): void {
  const items = [...root.querySelectorAll<HTMLElement>('[data-kc-fold]')]
  if (items.length === 0) return
  for (const item of items) item.removeAttribute('data-kc-folded')
  if (root.clientWidth === 0) return
  const rows = new Set(items.flatMap((item) => item.parentElement ?? []))
  // Kettu's own parts would rather shrink than run over, so they keep their size while it measures.
  root.setAttribute('data-kc-measuring', '')
  const steps = [...new Set(items.map((item) => Number(item.dataset['kcFold'])))].sort(
    (a, b) => a - b,
  )
  for (const step of steps) {
    if (!overflows(root, rows)) break
    for (const item of items) {
      if (Number(item.dataset['kcFold']) === step) item.setAttribute('data-kc-folded', '')
    }
  }
  root.removeAttribute('data-kc-measuring')
}

/** Leaves out what has `k-fold`, 1 first, while the component has no room for all of it. */
export function useFold(ref: RefObject<HTMLElement | null>, folds: boolean): void {
  // After every render, since any value may have become longer.
  useLayoutEffect(() => {
    if (folds && ref.current) fold(ref.current)
  })
  useLayoutEffect(() => {
    const root = ref.current
    if (!folds || !root) return
    let width = root.clientWidth
    const sizes = new ResizeObserver(() => {
      if (root.clientWidth === width) return
      width = root.clientWidth
      fold(root)
    })
    sizes.observe(root)
    return () => sizes.disconnect()
  }, [ref, folds])
}
