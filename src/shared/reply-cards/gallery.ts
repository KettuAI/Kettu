import type { ReplyCard } from './types'

/** One picture entry parsed from a `ui gallery` card's rows. */
export interface ReplyGalleryItem {
  path: string
  caption: string
  detail: string
}

const BRACKETED_LINK = /^!?\[[^\]]*\]\(<([^>\n]+)>\)$/
const PLAIN_LINK = /^!?\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)$/

/**
 * Reads the file path or URL from a `ui gallery` row's first cell. Unwraps Markdown image/link
 * syntax (`![alt](path)`, `[label](<path with spaces>)`) and inline-code backticks while keeping
 * literal parentheses in bare file paths intact.
 */
export function galleryPathOf(cell: string): string {
  const trimmed = cell.trim()
  const bracketed = BRACKETED_LINK.exec(trimmed)
  if (bracketed) return bracketed[1]!.trim()
  const plain = PLAIN_LINK.exec(trimmed)
  if (plain) return plain[1]!.trim()
  return trimmed.replaceAll('`', '').trim()
}

/** The pictures of a `ui gallery` card, skipping rows without a path. */
export function galleryItemsOf(card: ReplyCard): ReplyGalleryItem[] {
  if (card.type !== 'gallery') return []
  const items: ReplyGalleryItem[] = []
  for (const row of card.rows) {
    const path = galleryPathOf(row[0] ?? '')
    if (!path) continue
    items.push({
      path,
      caption: (row[1] ?? '').trim(),
      detail: row
        .slice(2)
        .map((cell) => cell.trim())
        .filter(Boolean)
        .join(' · '),
    })
  }
  return items
}
