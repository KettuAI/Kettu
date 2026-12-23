// Checking the arguments of a plugin's call, which come from an untrusted script. Each error says
// in plain English what the author has to pass.

export type Args = Record<string, unknown>

export function options(
  value: unknown,
  allowed: readonly string[],
  what = 'The options',
): Readonly<Args> {
  const given = value ?? {}
  if (typeof given !== 'object' || Array.isArray(given)) {
    throw new Error(`${what} must be an object`)
  }
  for (const key of Object.keys(given)) {
    if (!allowed.includes(key)) throw new Error(`${what} has no option ${key.slice(0, 100)}`)
  }
  return given as Args
}

export function text(o: Readonly<Args>, key: string, max: number): string {
  const value = o[key]
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    throw new Error(`${key} must be non-blank text of at most ${max} characters`)
  }
  return value
}

export function optionalText(o: Readonly<Args>, key: string, max: number): string | undefined {
  return o[key] === undefined ? undefined : text(o, key, max)
}

export function whole(
  o: Readonly<Args>,
  key: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const value = o[key]
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${key} must be a whole number from ${min} to ${max}`)
  }
  return value
}

export function flag(o: Readonly<Args>, key: string): boolean {
  const value = o[key]
  if (value !== undefined && typeof value !== 'boolean') {
    throw new Error(`${key} must be true or false`)
  }
  return value === true
}

export function oneOf<T extends string>(
  o: Readonly<Args>,
  key: string,
  values: readonly T[],
): T | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (!(values as readonly unknown[]).includes(value)) {
    throw new Error(`${key} must be one of ${values.join(', ')}`)
  }
  return value as T
}

/** A list of some of `values`, each once; `fallback` when it was left out. */
export function someOf<T extends string>(
  o: Readonly<Args>,
  key: string,
  values: readonly T[],
  fallback: readonly T[],
): ReadonlySet<T> {
  const value = o[key]
  if (value === undefined) return new Set(fallback)
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((item) => !(values as readonly unknown[]).includes(item))
  ) {
    throw new Error(`${key} must be a list of one or more of ${values.join(', ')}`)
  }
  return new Set(value as T[])
}

/** A list of at most `most` texts, or undefined when it was left out. */
export function texts(
  o: Readonly<Args>,
  key: string,
  most: number,
  max: number,
): string[] | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > most ||
    !value.every((item) => typeof item === 'string' && item !== '' && item.length <= max)
  ) {
    throw new Error(`${key} must be a list of 1 to ${most} texts`)
  }
  return value as string[]
}
