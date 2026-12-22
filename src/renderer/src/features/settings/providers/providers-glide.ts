import { attachGlideFill, supportsFineHover, type GlideFillOptions } from '@renderer/lib/glide-fill'

const TABLE_GLIDE: GlideFillOptions = {
  resolve: (target) => target.closest('.kmp-tr:not(.kmp-th)'),
}

// The entries reach over the gaps between them, so only headings and empty cells are no entry.
const CATALOG_GLIDE: GlideFillOptions = {
  resolve: (target) => target.closest('.kmp-cat-tile, .kmp-cat-ad'),
}

/** Ref of the providers table: one hover fill glides between its rows, none on touch layouts. */
export function attachProviderTableGlide(el: HTMLDivElement | null): (() => void) | void {
  if (!el || !supportsFineHover()) return
  return attachGlideFill(el, TABLE_GLIDE)
}

/** Ref of what holds the catalog's entries: one hover fill glides across all of its groups. */
export function attachProviderCatalogGlide(el: HTMLDivElement | null): (() => void) | void {
  if (!el || !supportsFineHover()) return
  return attachGlideFill(el, CATALOG_GLIDE)
}
