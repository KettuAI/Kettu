import { glideRef } from '@renderer/lib/row-glide'

/** Ref of the providers table: one hover fill glides between its rows. */
export const attachProviderTableGlide = glideRef({
  resolve: (target) => target.closest('.kmp-tr:not(.kmp-th)'),
})

/** Ref of a provider's models: the fill glides between the makers that open and close. */
export const attachModelListGlide = glideRef({
  resolve: (target) => target.closest('.kmp-vendor__h[data-fold]'),
})

/** Ref of a provider's connection: only the row that opens is pointed at. */
export const attachConnectionGlide = glideRef({
  resolve: (target) => target.closest('.kmp-row--open'),
})

/** Ref of the switches for what a list of models shows. */
export const attachModelFactsGlide = glideRef({
  resolve: (target) => target.closest('.kmp-show__row'),
})

/**
 * Ref of what holds the catalog's entries: one hover fill glides across all of its groups. The
 * entries reach over the gaps between them, so only headings and empty cells are no entry.
 */
export const attachProviderCatalogGlide = glideRef({
  resolve: (target) => target.closest('.kmp-cat-tile, .kmp-cat-ad'),
})
