// Keeps the marks of the fields the user edited, over saves by clients that may not know them and
// over config sync with computers that may not either.

import type { HostSyncModelProviderItem } from '@shared/config-sync-bridge'
import {
  MODEL_EDIT_FIELDS,
  fieldValues,
  hasEditedFields,
  isUnset,
  modelEdits,
  parseModelEdits,
  sameField,
  withField,
  withModelEdits,
} from '@shared/model-edits'
import {
  PROVIDER_MAX_MODELS,
  type ModelEditField,
  type ModelEdits,
  type ProviderModel,
} from '@shared/providers'

function reportedSame(model: ProviderModel, last: ProviderModel, field: ModelEditField): boolean {
  const reported = fieldValues(last.reported ?? {}, field)
  return Object.keys(reported).length > 0 && sameField({ id: model.id, ...reported }, model, field)
}

/**
 * Marks what a client's save changed. A client need not know the marks: a field is the user's once
 * its value differs from the one before. One that does know them says so where the value alone does
 * not, as for a context length fixed at what the provider says now.
 */
export function markEdits(
  models: readonly ProviderModel[],
  before: readonly ProviderModel[],
): ProviderModel[] {
  const beforeById = new Map(before.map((model) => [model.id, model]))
  return models.map((model) => {
    const last = beforeById.get(model.id)
    const known = last ? modelEdits(last) : {}
    const edits: ModelEdits = { ...known }
    const next = { ...model }
    delete next.reported
    if (last?.reported) next.reported = last.reported
    const giveBack = (field: ModelEditField) => {
      if (known[field]) edits[field] = false
    }

    for (const field of MODEL_EDIT_FIELDS) {
      // A client may send back the mark it was given, which says nothing about this save.
      const said = model.edits?.[field] === known[field] ? undefined : model.edits?.[field]
      if (said === false && known[field]) giveBack(field)
      else if (said === true && !isUnset(next, field)) edits[field] = true
      else if (last ? sameField(next, last, field) : isBlank(next, field)) continue
      // Restoring the provider's data leaves the model's mark out.
      else if (!next.userModified || isUnset(next, field)) giveBack(field)
      else if (field !== 'contextWindow' && last && reportedSame(next, last, field)) giveBack(field)
      else edits[field] = true
      if (edits[field] && last && !known[field]) {
        next.reported = { ...next.reported, ...fieldValues(last, field) }
      }
    }
    return withModelEdits(next, edits)
  })
}

/** Whether an added model says nothing about the field. */
function isBlank(model: ProviderModel, field: ModelEditField): boolean {
  if (field === 'name') return model.name === undefined
  if (field === 'reasoning') return !model.reasoning
  return isUnset(model, field)
}

/**
 * The models config sync brings, with the marks of both sides. What the other computer says about a
 * field stands. Where it says nothing, an edit made here stays: 0.1.99 and earlier send no marks,
 * and may have refreshed the edit away.
 */
export function syncedModels(
  incoming: readonly ProviderModel[],
  item: Pick<HostSyncModelProviderItem, 'modelEdits' | 'replaces'>,
  current: readonly ProviderModel[],
): ProviderModel[] {
  const knowsMarks = Array.isArray(item.modelEdits)
  const sent = new Map(
    (knowsMarks ? item.modelEdits! : [])
      .filter((each) => typeof each === 'object' && each !== null)
      .map((each) => [each.id, each]),
  )
  const currentById = new Map(current.map((model) => [model.id, model]))
  const merged = incoming.map((model) => {
    const theirs = sent.get(model.id)
    const said = parseModelEdits(theirs?.edits) ?? {}
    const mine = currentById.get(model.id)
    const known = mine ? modelEdits(mine) : {}
    let next: ProviderModel = { ...model }
    if (theirs?.userModified === true || mine?.userModified) next.userModified = true
    if (mine?.reported) next.reported = mine.reported
    const edits: ModelEdits = {}
    for (const field of MODEL_EDIT_FIELDS) {
      const same = mine !== undefined && sameField(next, mine, field)
      if (said[field] !== undefined) {
        edits[field] = said[field] === 'maybe' && same ? (known[field] ?? 'maybe') : said[field]
      } else if (known[field] && mine && !(item.replaces && knowsMarks)) {
        const dropped = field === 'price' && mine.priceCleared && !next.price
        const overwritten = knowsMarks || reportedSame(next, mine, field)
        if (same || dropped || (overwritten && !item.replaces)) {
          next = withField(next, field, mine)
          edits[field] = known[field]
        } else if (isUnset(next, field)) edits[field] = false
        else edits[field] = known[field] === 'maybe' ? 'maybe' : true
      } else if (known[field] !== undefined) edits[field] = false
      if (edits[field] && mine && !known[field]) {
        next.reported = { ...next.reported, ...fieldValues(mine, field) }
      }
    }
    return withModelEdits(next, edits)
  })
  if (knowsMarks || item.replaces) return merged
  // An earlier version drops an edited model once the provider stops listing it.
  const ids = new Set(incoming.map((model) => model.id))
  const kept = current.filter(
    (model) => !ids.has(model.id) && model.source === 'synced' && hasEditedFields(model),
  )
  return [...merged, ...kept].slice(0, Math.max(incoming.length, PROVIDER_MAX_MODELS))
}
