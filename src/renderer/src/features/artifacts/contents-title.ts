import type { TFunction } from 'i18next'
import type { ArtifactKind } from './model'

/** What the contents card of a kind lists. */
export function contentsTitle(kind: ArtifactKind, t: TFunction<['artifacts', 'common']>): string {
  switch (kind) {
    case 'document':
      return t('outline.short')
    case 'slides':
      return t('deck.slides')
    case 'sheet':
      return t('sheet.sheets')
    case 'web':
      return t('sheet.files')
    case 'canvas':
    case 'diagram':
      return t('pages.title')
  }
}
