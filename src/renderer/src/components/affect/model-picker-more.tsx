import type { PickerModel } from './model-picker'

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
