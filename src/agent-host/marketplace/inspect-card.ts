import { validateCardFiles } from '@shared/market-cards'
import type { MarketInspectItem } from '@shared/market-inspect'

/** A card for replies: a folder with `card.json`, checked as installing checks it. */
export function inspectCardFiles(
  files: readonly { path: string; data: Buffer }[],
  subpath: string,
  fallbackName: string,
  linkFound: string | null,
): MarketInspectItem {
  const base = {
    key: `card:${subpath || '.'}`,
    kind: 'card' as const,
    subpath,
    summary: {
      fileCount: files.length,
      bytes: files.reduce((sum, file) => sum + file.data.length, 0),
    },
  }
  const checked = validateCardFiles(
    files.map((file) => ({ path: file.path, bytes: new Uint8Array(file.data) })),
  )
  if (linkFound !== null || !checked.ok) {
    const first = checked.ok ? undefined : checked.problems[0]
    return {
      ...base,
      name: fallbackName,
      version: null,
      description: null,
      valid: false,
      problem:
        linkFound !== null
          ? `Symlinks are not allowed (${linkFound})`
          : first
            ? `${first.message} (${first.path})`
            : 'Invalid card',
    }
  }
  const { manifest } = checked
  return {
    ...base,
    name: manifest.name,
    slug: manifest.id,
    version: manifest.version,
    description: manifest.description,
    valid: true,
  }
}
