// Polyfills `URL.parse` (WHATWG URL Standard) for older WebKit / Safari (< 18) engines where
// `URL.parse` is absent. Import this module before any code that calls `URL.parse`.

export interface UrlConstructorLike {
  new (url: string | URL, base?: string | URL): URL
  parse?: (url: string | URL, base?: string | URL) => URL | null
}

/**
 * Installs a spec-compliant `URL.parse(url, base?)` method on `target` when missing. Returns
 * `true` when installed, or `false` if `target` already defines `parse` or is unavailable.
 */
export function installUrlParsePolyfill(
  target: UrlConstructorLike | undefined = typeof URL === 'function'
    ? (URL as unknown as UrlConstructorLike)
    : undefined,
): boolean {
  if (typeof target !== 'function' || typeof target.parse === 'function') return false
  const parse = function parse(...args: [url?: string | URL, base?: string | URL]): URL | null {
    if (args.length === 0) {
      throw new TypeError(
        "Failed to execute 'parse' on 'URL': 1 argument required, but only 0 present.",
      )
    }
    const [url, base] = args
    try {
      // Omit the second argument when `base` is `undefined` so older WebKit builds do not
      // coerce an explicit `undefined` base to the string "undefined".
      return base === undefined
        ? new target(url as string | URL)
        : new target(url as string | URL, base)
    } catch {
      return null
    }
  }
  Object.defineProperty(target, 'parse', {
    value: parse,
    writable: true,
    enumerable: true,
    configurable: true,
  })
  return true
}

installUrlParsePolyfill()
