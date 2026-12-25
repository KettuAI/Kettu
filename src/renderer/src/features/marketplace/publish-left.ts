// What is still left of a draft, each with the way to the place where it is done.

import { useTranslation } from 'react-i18next'
import { LISTING_LINE_CHARS, LISTING_NAME_CHARS } from '@shared/market-publish'
import { type LeftItem, sameCode } from '@shared/market-listing-text'
import { languageName } from './publish-language'
import type { LeftRow } from './publish-page'
import type { Editing, PublishReview } from './publish-review-state'
import { spaced } from './publish-words'

/** Each thing that is left, in words, with the way to it. */
export function useLeftRows(
  review: PublishReview,
  {
    pickCategory,
    pickLicense,
  }: {
    pickCategory: () => void
    pickLicense: () => void
  },
): { blocking: LeftRow[]; suggested: LeftRow[] } {
  const { t } = useTranslation('marketplace')
  const { left, text, rows, failedRows } = review
  const goEdit = (code: string | undefined, what: Editing) => {
    review.setMode('edit')
    if (code) review.setLanguage(code)
    review.openBlock(what, code)
  }
  const write = (code: string) => {
    review.setMode('edit')
    review.setLanguage(code)
    void review.writeReadme(code)
  }
  const row = (item: LeftItem, index: number): LeftRow => {
    const language = item.language ? languageName(item.language) : ''
    const key = `${item.id}:${item.language ?? ''}:${index}`
    switch (item.id) {
      case 'name':
        return {
          key,
          title: t('publishPage.left.name', { language }),
          why: t('publishPage.left.nameWhy'),
          run: () => goEdit(item.language, 'name'),
        }
      case 'line':
        return {
          key,
          title: t('publishPage.left.line', { language }),
          why: t(
            item.language && text && sameCode(item.language, text.original)
              ? 'publishPage.left.lineWhy'
              : 'publishPage.left.lineWhyEnglish',
          ),
          run: () => goEdit(item.language, 'line'),
        }
      case 'too-long':
        return {
          key,
          title: t('publishPage.left.tooLong', { language }),
          why: t('publishPage.left.tooLongWhy', {
            line: LISTING_LINE_CHARS,
            name: LISTING_NAME_CHARS,
          }),
          run: () => goEdit(item.language, 'line'),
        }
      case 'category':
        return {
          key,
          title: t('publishPage.left.category'),
          why: t('publishPage.left.categoryWhy'),
          run: pickCategory,
        }
      case 'license':
        return {
          key,
          title: t('market.publish.license'),
          why: t('market.publish.licenseLine'),
          run: pickLicense,
        }
      case 'checks':
        return {
          key,
          title: t('publishPage.left.checks', { count: failedRows }),
          why: rows
            .filter((each) => each.state === 'bad')
            .map((each) => each.title)
            .join(' · '),
          run: review.fixWithAgent,
        }
      case 'readme':
        return {
          key,
          title: t('publishPage.left.readme'),
          why: t('publishPage.left.readmeWhy'),
          run: () => write(review.readmeLanguage),
        }
      case 'readme-original':
        return {
          key,
          title: t('publishPage.left.readmeOriginal'),
          why: t('publishPage.left.readmeOriginalWhy', { language }),
          run: () => write(review.mine),
        }
    }
  }
  // A language's name stands in most of them.
  const rowsOf = (items: LeftItem[]): LeftRow[] =>
    items.map((item, index) => {
      const made = row(item, index)
      return { ...made, title: spaced(made.title), why: spaced(made.why) }
    })
  return { blocking: rowsOf(left.blocking), suggested: rowsOf(left.suggested) }
}
