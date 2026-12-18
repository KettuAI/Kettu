// Pure sorting and filtering helpers for the Settings > Harnesses list.

export interface HarnessListEntry {
  readonly harnessId: string
  readonly harnessName: string
}

const collators = new Map<string, Intl.Collator>()

function nameCollatorFor(locale: string | undefined): Intl.Collator {
  const key = locale ?? ''
  let collator = collators.get(key)
  if (!collator) {
    if (collators.size > 32) collators.clear()
    collator = new Intl.Collator(locale || undefined, {
      sensitivity: 'base',
      numeric: true,
    })
    collators.set(key, collator)
  }
  return collator
}

/**
 * Sorts harnesses A-Z by display name using a locale-aware collator (case/accent insensitive,
 * natural numeric ordering), breaking display-name ties by harness id. Does not mutate `items`.
 */
export function sortHarnessesByName<T extends HarnessListEntry>(
  items: readonly T[],
  locale?: string,
): T[] {
  const collator = nameCollatorFor(locale)
  return [...items].sort((a, b) => {
    const byName = collator.compare(a.harnessName, b.harnessName)
    if (byName !== 0) return byName
    const byId = collator.compare(a.harnessId, b.harnessId)
    if (byId !== 0) return byId
    return a.harnessId < b.harnessId ? -1 : a.harnessId > b.harnessId ? 1 : 0
  })
}

/**
 * Case-insensitive substring match against a harness's display name and id.
 * Blank or whitespace-only queries match every harness.
 */
export function matchesHarnessQuery(item: HarnessListEntry, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (needle === '') return true
  return (
    item.harnessName.toLowerCase().includes(needle) || item.harnessId.toLowerCase().includes(needle)
  )
}
