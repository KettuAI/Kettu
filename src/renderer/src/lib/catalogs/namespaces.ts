import type { ResourceLanguage } from 'i18next'

/** One language's catalogs by namespace, from what `import.meta.glob` found by path. */
export function byNamespace(files: Record<string, Record<string, unknown>>): ResourceLanguage {
  return Object.fromEntries(
    Object.entries(files).map(([path, messages]) => [/([^/]+)\.json$/.exec(path)![1]!, messages]),
  ) as ResourceLanguage
}
