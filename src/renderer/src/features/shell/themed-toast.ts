import { createElement, type ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import type { ToastView } from '@renderer/components/affect/toaster'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { Themed } from '@renderer/features/theme-components/themed'

export interface ToastSpot {
  edge: 'top' | 'bottom'
  side: 'left' | 'center' | 'right'
}

const TOP: ToastSpot = { edge: 'top', side: 'center' }
const SPOTS: Readonly<Record<string, ToastSpot>> = {
  top: TOP,
  'top-left': { edge: 'top', side: 'left' },
  'top-right': { edge: 'top', side: 'right' },
  bottom: { edge: 'bottom', side: 'center' },
  'bottom-left': { edge: 'bottom', side: 'left' },
  'bottom-right': { edge: 'bottom', side: 'right' },
}

/** Where `at` in a theme's layout puts the toasts. */
export const toastSpot = (at: string | undefined): ToastSpot =>
  at !== undefined && Object.hasOwn(SPOTS, at) ? (SPOTS[at] ?? TOP) : TOP

const words = (part: unknown): string => (typeof part === 'string' ? part : '')
const idOf = (index: number): string => `button-${index + 1}`

/** A toast as the theme draws it. */
export function ThemedToast({
  of,
  toast,
}: {
  of: ActiveComponent<'window.toast'>
  toast: ToastView
}): ReactElement {
  const { t } = useTranslation('common')
  const { type, actions, duration } = toast
  const at = (name: string) => actions.find((_, index) => idOf(index) === name)
  return createElement(Themed<'window.toast'>, {
    of,
    data: {
      tone: toast.tone ?? (type === 'default' ? 'plain' : type),
      title: words(toast.title),
      description: words(toast.description) || undefined,
      buttons: actions.map(({ label }, index) => ({ id: idOf(index), label })),
      behind: toast.behind,
      seconds: duration === undefined ? undefined : duration / 1000,
      closeLabel: t('actions.dismiss'),
    },
    actions: { close: toast.close },
    actionOf: (name) => at(name)?.run,
    parts: { icon: toast.icon, timer: toast.timer },
    partOf: (name) => at(name)?.icon,
    fallback: toast.fallback,
  })
}
