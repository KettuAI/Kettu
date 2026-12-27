// How a model reads in one line, such as on the composer's button: its parts in the order the user
// gave them, the ones left out, and how much of where it comes from is told.

/** The parts of the line, in the order they have until the user changes it. */
export const MODEL_LINE_PARTS = ['model', 'effort', 'source'] as const
export type ModelLinePart = (typeof MODEL_LINE_PARTS)[number]

/** The nearest of where a model comes from, its upstream or else its source; or both. */
export const MODEL_LINE_SOURCES = ['nearest', 'full'] as const
export type ModelLineSource = (typeof MODEL_LINE_SOURCES)[number]

export interface ModelLine {
  /** Every part once. */
  order: ModelLinePart[]
  /** The parts left out, which keep their place in the order; never the model itself. */
  hidden: ModelLinePart[]
  source: ModelLineSource
}

export const DEFAULT_MODEL_LINE: ModelLine = {
  order: [...MODEL_LINE_PARTS],
  hidden: [],
  source: 'nearest',
}

/** Everything about a model, for a hover text, whatever the user left out of the line. */
export const WHOLE_MODEL_LINE: ModelLine = { ...DEFAULT_MODEL_LINE, source: 'full' }

const isPart = (value: unknown): value is ModelLinePart =>
  (MODEL_LINE_PARTS as readonly unknown[]).includes(value)

const isSource = (value: unknown): value is ModelLineSource =>
  (MODEL_LINE_SOURCES as readonly unknown[]).includes(value)

const partsOf = (value: unknown): ModelLinePart[] =>
  Array.isArray(value) ? [...new Set<unknown>(value)].filter(isPart) : []

/** A stored line: what this version does not know is dropped, and what is missing is put back. */
export function readModelLine(value: unknown): ModelLine {
  const stored = (typeof value === 'object' && value !== null ? value : {}) as Record<
    keyof ModelLine,
    unknown
  >
  const order = partsOf(stored.order)
  return {
    order: [...order, ...MODEL_LINE_PARTS.filter((part) => !order.includes(part))],
    hidden: partsOf(stored.hidden).filter((part) => part !== 'model'),
    source: isSource(stored.source) ? stored.source : DEFAULT_MODEL_LINE.source,
  }
}

const WORDS = [...MODEL_LINE_PARTS, ...MODEL_LINE_SOURCES].map((word) => `"${word}"`).join(', ')

/** Why a value is no line as it is stored, with nothing missing, unknown or said twice; else null. */
export function checkModelLine(value: unknown, path: string): string | null {
  const { order, hidden, source, ...rest } = (
    typeof value === 'object' && value !== null ? value : {}
  ) as Record<string, unknown>
  const once = (list: unknown): list is ModelLinePart[] =>
    Array.isArray(list) && list.every(isPart) && new Set(list).size === list.length
  const fine =
    once(order) &&
    order.length === MODEL_LINE_PARTS.length &&
    once(hidden) &&
    !hidden.includes('model') &&
    isSource(source) &&
    Object.keys(rest).length === 0
  return fine
    ? null
    : `"${path}" must order each part once, hide any but the model, and tell a source, of ${WORDS}`
}

/** The parts the line has, in its order. */
export const shownModelParts = ({ order, hidden }: ModelLine): ModelLinePart[] =>
  order.filter((part) => !hidden.includes(part))

/** Whether nothing was changed yet. */
export const isDefaultModelLine = ({ order, hidden, source }: ModelLine): boolean =>
  hidden.length === 0 &&
  source === DEFAULT_MODEL_LINE.source &&
  order.every((part, i) => part === MODEL_LINE_PARTS[i])
