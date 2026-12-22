import { pageGlide } from '@renderer/lib/page-glide'

/** The rows of a grouped card that do something; plain text, a search box or chips take no fill. */
export const glideListRows = pageGlide('.mx-row:has(> .mx-row__end, .mx-danger-row-btn)')
