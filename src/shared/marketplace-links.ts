// The address of one Marketplace listing: its page on the web, `https://kettu.sh/marketplace/...`,
// and the app link of that page, `kettu://marketplace/...`, name it with the same two forms,
// `@<handle>/<slug>` and, for a listing only people with the link can see, `s/<code>`.
// Security invariant: an app link comes from a web page, so it opens a listing's page and nothing
// else. It carries no version, source or wish to install, and any other form of it is ignored.

/** `@<handle>/<slug>` or `s/<code>`, as `marketplaceAddress` let it through. */
export type MarketplaceAddress = string

const NAME = '[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?'
const ADDRESS = new RegExp(`^(?:@${NAME}/${NAME}|s/[0-9A-Za-z]{10,32})$`)
const APP_PREFIX = 'kettu://marketplace/'
const WEB_PREFIX = 'https://kettu.sh/marketplace/'

/** The address `value` is, compared as written: nothing is trimmed, decoded or put in lower case. */
export function marketplaceAddress(value: unknown): MarketplaceAddress | null {
  return typeof value === 'string' && ADDRESS.test(value) ? value : null
}

/** The listing an app link opens; null for a link of any other form. */
export function parseMarketplaceLink(raw: string): MarketplaceAddress | null {
  return raw.startsWith(APP_PREFIX) ? marketplaceAddress(raw.slice(APP_PREFIX.length)) : null
}

/**
 * The listing's web page as the service gave it, once it is known to be one; null without one, from
 * a service that has none, or for any other address, so nothing else is ever shown or copied.
 */
export function marketplaceShareUrl(value: unknown): string | null {
  return typeof value === 'string' &&
    value.startsWith(WEB_PREFIX) &&
    marketplaceAddress(value.slice(WEB_PREFIX.length)) !== null
    ? value
    : null
}

/** The web page of the listing an app link named, which the link was opened from. */
export function marketplaceWebPage(address: MarketplaceAddress): string {
  return `${WEB_PREFIX}${address}`
}
