// Pre-bind static unified `[plugin, options]` tuples into plain plugin functions so Streamdown's
// processor cache can key them by WeakMap function ID instead of JSON-stringifying static option
// schemas (such as rehype-sanitize's default schema) on every block render.

type UnifiedAttacher = (this: unknown, ...args: unknown[]) => unknown

/**
 * Wraps a static `[plugin, ...options]` unified tuple in a stable attacher function with those
 * options bound. Plain plugin functions and non-callable entries pass through unchanged.
 */
export function bindPluginTuple<T>(entry: T): T {
  if (!Array.isArray(entry) || typeof entry[0] !== 'function') return entry
  const [attacher, ...settings] = entry as [UnifiedAttacher, ...unknown[]]
  return function boundPlugin(this: unknown) {
    return attacher.apply(this, settings)
  } as unknown as T
}
