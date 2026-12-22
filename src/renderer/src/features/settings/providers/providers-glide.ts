import { glideRef } from '@renderer/lib/row-glide'

/** Ref of the providers table: one hover fill glides between its rows. */
export const attachProviderTableGlide = glideRef({
  resolve: (target) => target.closest('.kmp-tr:not(.kmp-th)'),
})

/**
 * Ref of what holds the catalog's entries: one hover fill glides across all of its groups. The
 * entries reach over the gaps between them, so only headings and empty cells are no entry.
 */
export const attachProviderCatalogGlide = glideRef({
  resolve: (target) => target.closest('.kmp-cat-tile, .kmp-cat-ad'),
})
