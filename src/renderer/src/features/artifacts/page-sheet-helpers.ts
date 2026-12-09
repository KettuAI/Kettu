import {
  ArrowHorizontalIcon,
  ComputerIcon,
  FitToScreenIcon,
  SmartPhone01Icon,
  Tablet01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import type { TFunction } from 'i18next'
import type { PageErrors } from '@shared/artifact-runtime/page-errors'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { PAGE_WIDTHS, setPageWidth, type PageWidth } from '@renderer/stores/artifact-page-width'
import { errorLines } from './page-error-handoff'

const WIDTH_ICON = { 1280: ComputerIcon, 768: Tablet01Icon, 390: SmartPhone01Icon } as const

export function copyPageErrors(pages: readonly PageErrors[]): void {
  void navigator.clipboard
    .writeText(errorLines(pages).join('\n'))
    .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
}

export function pageWidthIcon(width: PageWidth): IconSvgElement {
  return width === 'fill' ? ArrowHorizontalIcon : WIDTH_ICON[width]
}

export function pageWidthLabel(width: PageWidth, scale: number, t: TFunction<'artifacts'>): string {
  const name = width === 'fill' ? t('sheet.width.fill') : t(`sheet.width.${width}`)
  return width !== 'fill' && scale < 1
    ? t('sheet.width.scaled', { width, percent: Math.round(scale * 100) })
    : name
}

export function pageWidthItems(
  id: string,
  width: PageWidth,
  t: TFunction<'artifacts'>,
): MenuItem[] {
  const name = (w: PageWidth) => (w === 'fill' ? t('sheet.width.fill') : t(`sheet.width.${w}`))
  return [
    {
      label: name('fill'),
      icon: FitToScreenIcon,
      checked: width === 'fill',
      onSelect: () => setPageWidth(id, 'fill'),
    },
    ...PAGE_WIDTHS.map((w, i) => ({
      label: name(w),
      icon: WIDTH_ICON[w],
      checked: width === w,
      divider: i === 0,
      onSelect: () => setPageWidth(id, w),
    })),
  ]
}
