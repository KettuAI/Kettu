import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'

/**
 * Puts the interface's words in place of the ones `@pierre/diffs` writes into a diff, for its
 * `onPostRender`. The library keeps the elements, so a click on them still unfolds the lines.
 */
export function useDiffLabels(): (container: HTMLElement) => void {
  const { t } = useTranslation('files')
  return useCallback(
    (container: HTMLElement) => {
      const root = container.shadowRoot
      if (!root) return
      const write = (selector: string, text: (element: HTMLElement) => string) => {
        for (const element of root.querySelectorAll<HTMLElement>(selector)) {
          const next = text(element)
          if (element.textContent !== next) element.textContent = next
        }
      }
      write('[data-unmodified-lines]', (element) => {
        // The library gives the number in its label only, with separators in it.
        const digits = element.textContent.replace(/\D/g, '')
        return digits ? t('diff.unmodified', { count: Number(digits) }) : t('diff.moreUnmodified')
      })
      write('[data-expand-all-button]', () => t('diff.expandAll'))
      write('[data-no-newline] > span', () => t('diff.noNewline'))
      for (const element of root.querySelectorAll('[data-expand-line][aria-label]')) {
        element.setAttribute('aria-label', t('diff.expandLine'))
      }
    },
    [t],
  )
}
