// The part of an item's page a link opens it with.

export type ItemTab = 'about' | 'talk' | 'versions'

/** The tab a page opens with next, for a link that means one of them. */
export const wanted = new Map<string, ItemTab>()
