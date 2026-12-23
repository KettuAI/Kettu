// Which models Cursor's CLI names that a session did not list. The CLI gives every variant an id of
// its own (`claude-4.5-opus-high-thinking`), while a session offers the base model
// (`claude-opus-4-5`) with its effort, context and speed as options.

/** What a variant adds to the name of its base model. */
const VARIANT = new Set([
  ...['none', 'off', 'minimal', 'low', 'medium', 'high', 'extra', 'xhigh', 'max', 'ultra'],
  ...['thinking', 'nothinking', 'fast', 'slow', 'priority', 'standard', 'default'],
  ...['preview', 'latest', 'beta', 'exp', 'experimental'],
])
/** The vendor's name, which Cursor writes for some of its models and leaves out for others. */
const VENDOR = new Set(['claude', 'anthropic', 'openai', 'google', 'xai', 'cursor'])
/** The words that make another model of the same version, rather than a variant of it. */
const MODEL = new Set([
  ...['mini', 'nano', 'pro', 'lite', 'flash', 'plus', 'codex', 'spark', 'air', 'code'],
  ...['opus', 'sonnet', 'haiku', 'fable'],
])

interface BaseModel {
  words: string[]
  version: string
}

/** The base model an id or a name stands for, or null when it names no version to tell it by. */
function baseOf(id: string): BaseModel | null {
  const parts = id
    .toLowerCase()
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .split(/[^a-z0-9]+/)
    // A context window (`1m`, `200k`) and a date are no part of the model.
    .filter((part) => part && !/^\d+[km]$/.test(part) && !/^\d{6,}$/.test(part))
  const numbers = parts.filter((part) => /^\d+$/.test(part))
  while (numbers.length > 1 && numbers.at(-1) === '0') numbers.pop()
  const words = parts.filter(
    (part) => !/^\d+$/.test(part) && !VARIANT.has(part) && !VENDOR.has(part),
  )
  if (words.length === 0 || !parts.some((part) => /\d/.test(part))) return null
  return { words: [...new Set(words)].sort(), version: numbers.join('.') }
}

/** Whether `model` is `known`, or `known` with a word that Kettu cannot tell from a variant's. */
function covers(known: BaseModel, model: BaseModel): boolean {
  return (
    known.version === model.version &&
    known.words.every((word) => model.words.includes(word)) &&
    model.words.every((word) => known.words.includes(word) || !MODEL.has(word))
  )
}

/**
 * The models of `ids`, by one id each, whose base model is none of `listed`. An id that names no
 * base model Kettu can make out is left out, since it may well be a variant of a listed one.
 */
export function missingCursorModels(
  ids: readonly string[],
  listed: readonly { value: string; name: string }[],
): string[] {
  const known = listed.flatMap(({ value, name }) =>
    [baseOf(value), baseOf(name)].filter((base) => base !== null),
  )
  const missing: string[] = []
  // The shortest id is the closest to the base model's own.
  for (const id of [...ids].sort((a, b) => a.length - b.length)) {
    const base = baseOf(id)
    if (!base || known.some((other) => covers(other, base))) continue
    known.push(base)
    missing.push(id)
  }
  return missing
}
