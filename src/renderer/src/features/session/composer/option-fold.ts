import { useLayoutEffect, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'

/**
 * Folds the composer's options into one menu while their own menus do not fit beside the mode and
 * the model with every label whole. `button` is that menu's button, and `options` what decides
 * anew when it changes. The state is an attribute the styles read, set before the paint, so a
 * composer that resizes neither renders again nor shows a cut label first.
 */
export function useOptionFold(
  button: RefObject<HTMLElement | null>,
  options: readonly unknown[],
): void {
  const { i18n } = useTranslation()
  useLayoutEffect(() => {
    const composer = button.current?.closest<HTMLElement>('.kettu-composer')
    if (!button.current || !composer) return
    const picker = composer.querySelector('.kettu-model-picker')
    // A theme may draw the row itself, so it is found by what it holds.
    let row = button.current.parentElement
    while (row && row !== composer && !row.matches('.ui-ccc__tools') && !row.contains(picker)) {
      row = row.parentElement
    }
    if (!row) return
    const line = row
    const fit = (): void => {
      composer.dataset.options = 'measure'
      const over = line.scrollWidth > line.clientWidth
      composer.dataset.options = over ? 'folded' : 'inline'
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(line)
    // The mode's and the model's names change without the row's width.
    if (picker) observer.observe(picker)
    const mode = composer.querySelector('.ui-ccc__approval:not(.kettu-option)')
    if (mode) observer.observe(mode)
    // The stash gains and loses a button with the box's text.
    const stash = composer.querySelector('.ks-stash-controls')
    if (stash) observer.observe(stash)
    return () => {
      observer.disconnect()
      delete composer.dataset.options
    }
  }, [button, options, i18n.language])
}
