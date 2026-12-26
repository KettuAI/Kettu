// Which fields of a provider's model the user edited. An edited field keeps its value; the others
// follow what the provider or its preset says.

import type { SyncedModelEdits } from './config-sync-bridge'
import type { ModelEditField, ModelEdits, ProviderModel } from './providers'

export const MODEL_EDIT_FIELDS: readonly ModelEditField[] = [
  'name',
  'contextWindow',
  'price',
  'reasoning',
]

type ModelValues = Pick<ProviderModel, 'id'> & Partial<ProviderModel>

const FIELD_KEYS = {
  name: ['name'],
  contextWindow: ['contextWindow', 'contextFilled'],
  price: ['price', 'priceCleared'],
  reasoning: ['reasoning', 'reasoningLevels'],
} as const

/** The part of a model that holds `field`, as it is stored. */
export function fieldValues(
  model: Partial<ProviderModel>,
  field: ModelEditField,
): Partial<ProviderModel> {
  return Object.fromEntries(
    FIELD_KEYS[field].flatMap((key) => (model[key] === undefined ? [] : [[key, model[key]]])),
  )
}

/** The model with `field` as `from` has it. */
export function withField(
  model: ProviderModel,
  field: ModelEditField,
  from: Partial<ProviderModel>,
): ProviderModel {
  const next = { ...model }
  const values = fieldValues(from, field)
  for (const key of FIELD_KEYS[field]) {
    if (values[key] === undefined && key !== 'contextWindow' && key !== 'price') delete next[key]
  }
  return Object.assign(next, values)
}

function comparable(model: ModelValues, field: ModelEditField): string {
  if (field === 'name') return model.name ?? model.id
  if (field === 'contextWindow') {
    return String(model.contextFilled ? null : (model.contextWindow ?? null))
  }
  if (field === 'price') {
    const { price } = model
    if (!price) return model.priceCleared ? 'cleared' : 'none'
    const { currency, input, output, cacheRead, cacheWrite } = price
    return JSON.stringify([currency, input, output, cacheRead ?? null, cacheWrite ?? null])
  }
  return model.reasoning ? JSON.stringify(model.reasoningLevels ?? []) : 'none'
}

export function sameField(a: ModelValues, b: ModelValues, field: ModelEditField): boolean {
  return comparable(a, field) === comparable(b, field)
}

/** Whether the field holds nothing of the user's: a listing or a preset fills it in. */
export function isUnset(model: Partial<ProviderModel>, field: ModelEditField): boolean {
  if (field === 'contextWindow') return model.contextFilled === true || model.contextWindow == null
  return field === 'price' && !model.price && !model.priceCleared
}

/**
 * The marks of a model. Earlier versions marked the model as a whole, so each of its fields may
 * have been edited until it is compared with what the provider says.
 */
export function modelEdits(model: Partial<ProviderModel>): ModelEdits {
  // Config sync with 0.1.99 and earlier brought this one alone.
  if (model.priceCleared && !model.edits?.price) return { ...ownMarks(model), price: true }
  return ownMarks(model)
}

function ownMarks(model: Partial<ProviderModel>): ModelEdits {
  if (model.edits) return model.edits
  if (!model.userModified || model.onlyTicked) return {}
  const edits: ModelEdits = {}
  for (const field of MODEL_EDIT_FIELDS) if (!isUnset(model, field)) edits[field] = 'maybe'
  return edits
}

export function isFieldEdited(model: Partial<ProviderModel>, field: ModelEditField): boolean {
  return Boolean(modelEdits(model)[field])
}

/** Whether the user edited more of the model than its tick. */
export function hasEditedFields(model: ProviderModel): boolean {
  return Object.values(modelEdits(model)).some(Boolean)
}

/** The model with these marks, and with the whole-model ones earlier versions go by. */
export function withModelEdits(model: ProviderModel, edits: ModelEdits): ProviderModel {
  const next = { ...model }
  delete next.onlyTicked
  const ordered: ModelEdits = {}
  for (const field of MODEL_EDIT_FIELDS) {
    if (edits[field] !== undefined) ordered[field] = edits[field]
  }
  const edited = Object.values(ordered).some(Boolean)
  if (edited) next.userModified = true
  else if (next.userModified) next.onlyTicked = true
  if (Object.keys(ordered).length > 0) next.edits = ordered
  else delete next.edits

  const reported: Partial<ProviderModel> = {}
  for (const field of MODEL_EDIT_FIELDS) {
    if (ordered[field] && next.reported) Object.assign(reported, fieldValues(next.reported, field))
  }
  if (Object.keys(reported).length > 0) next.reported = reported
  else delete next.reported
  return next
}

/** Reads marks sent by a client or another computer. */
export function parseModelEdits(value: unknown): ModelEdits | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const edits: ModelEdits = {}
  for (const field of MODEL_EDIT_FIELDS) {
    const mark = (value as Record<string, unknown>)[field]
    if (typeof mark === 'boolean' || mark === 'maybe') edits[field] = mark
  }
  return edits
}

/** The marks of all models, as config sync sends them. */
export function syncedModelEdits(models: readonly ProviderModel[]): SyncedModelEdits[] {
  return models.flatMap((model) => {
    const edits = modelEdits(model)
    const marked = Object.keys(edits).length > 0
    if (!model.userModified && !marked) return []
    return [
      {
        id: model.id,
        ...(model.userModified ? { userModified: true } : {}),
        ...(model.onlyTicked ? { onlyTicked: true } : {}),
        ...(marked ? { edits: { ...edits } } : {}),
      },
    ]
  })
}
