import { useLayoutEffect, type RefObject } from 'react'
import { attachGlideFill, supportsFineHover } from '@renderer/lib/glide-fill'
import type { PickerModel } from './model-picker'

const SETTINGS_GLIDE_ROW = '.kettu-assign-mode-row, .ui-mdpc__toggle'
const SETTINGS_GLIDE_OPEN_ROW =
  '.kettu-assign-mode-row[data-open], .kettu-assign-mode-row[aria-expanded="true"]'

/** Glides one shared hover fill across clickable rows in the model picker's bottom settings area. */
export function useModelPickerSettingsGlide(
  settingsRef: RefObject<HTMLElement | null>,
  active: boolean,
  resetKey: string,
): void {
  useLayoutEffect(() => {
    const box = settingsRef.current
    if (!active || !box || !supportsFineHover()) return
    return attachGlideFill(box, {
      resolve: (target) => {
        const row = target.closest(SETTINGS_GLIDE_ROW)
        if (row && box.contains(row)) {
          return row.matches(':disabled, [aria-disabled="true"]') ? null : row
        }
        if (target.closest('.ui-mdpc__effort-slot, .ui-mdpc__effort, .ui-mdpc__fold')) {
          return null
        }
        if (target === box || target.classList.contains('ui-mdpc__toggle-row')) {
          return undefined
        }
        return null
      },
      rest: () => box.querySelector(SETTINGS_GLIDE_OPEN_ROW),
      followFocus: true,
    })
  }, [settingsRef, active, resetKey])
}

/** How many models outside the menu a search lists; a longer word narrows them down. */
const SEARCH_MORE_ROWS = 6

/** The rows of More models: the menu's own in `order`, then what a search finds beyond it. */
export function listedInMore({
  models,
  order,
  searchMore,
  query,
  filter,
}: {
  models: readonly PickerModel[]
  order: readonly string[] | undefined
  searchMore: readonly PickerModel[]
  /** Trimmed and in lower case. */
  query: string
  filter: ((model: PickerModel, query: string) => boolean) | undefined
}): PickerModel[] {
  const matches = (model: PickerModel) =>
    filter
      ? filter(model, query)
      : `${model.name} ${model.flyDetail ?? ''} ${model.group ?? ''}`.toLowerCase().includes(query)
  const found = models.filter(matches)
  if (order) {
    const place = new Map(order.map((id, i) => [id, i]))
    found.sort((a, b) => (place.get(a.id) ?? place.size) - (place.get(b.id) ?? place.size))
  }
  return [...found, ...searchMore.filter(matches).slice(0, SEARCH_MORE_ROWS)]
}

/** What a row offers in place of its bars when its model cannot answer. */
export function RowFix({
  action,
  onPick,
}: {
  action: NonNullable<PickerModel['action']>
  onPick: (id: string) => void
}) {
  return (
    <button
      type="button"
      tabIndex={-1}
      className="kmp-link kmp-optfix"
      onClick={(e) => {
        e.stopPropagation()
        if (action.pick) onPick(action.pick)
        else action.onSelect?.()
      }}
    >
      {action.label}
    </button>
  )
}
