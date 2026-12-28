/**
 * Compact case-insensitive + NFC path lookup index for workspace file/folder sets and lists.
 *
 * Avoids duplicating an entire workspace path `Set` into a full lowercased `Map<string, string>`:
 * - Entries already in folded (all-lowercase + NFC) form are resolved directly via `set.has(folded)`
 *   in O(1) with zero extra memory.
 * - Only entries containing uppercase letters or non-NFC Unicode are indexed in a compact
 *   open-addressing `Int32Array` hash table pointing back to the original string references (zero
 *   retained lowercased string copies).
 */

const LINEAR_SET_LIMIT = 32
const LINEAR_LIST_LIMIT = 64

export function hasNonAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) return true
  }
  return false
}

export function foldCaseKey(value: string): string {
  return (hasNonAscii(value) ? value.normalize('NFC') : value).toLowerCase()
}

/** True when `value` differs from its NFC + lowercase folded form. */
function needsCaseFold(value: string): boolean {
  let nonAscii = false
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 65 && code <= 90) return true
    if (code > 0x7f) nonAscii = true
  }
  if (!nonAscii) return false
  return value.normalize('NFC').toLowerCase() !== value
}

/** 32-bit FNV-1a + Murmur3 avalanche over folded code units, allocation-free for ASCII strings. */
function hashFolded(value: string): number {
  let h = 0x811c9dc5
  let nonAscii = false
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code > 0x7f) {
      nonAscii = true
      break
    }
    const folded = code >= 65 && code <= 90 ? code | 32 : code
    h ^= folded
    h = Math.imul(h, 0x01000193)
  }
  if (nonAscii) {
    const folded = value.normalize('NFC').toLowerCase()
    h = 0x811c9dc5
    for (let i = 0; i < folded.length; i++) {
      h ^= folded.charCodeAt(i)
      h = Math.imul(h, 0x01000193)
    }
  }
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return h >>> 0
}

/** Allocation-free case-insensitive comparison against an already-folded `foldedTarget`. */
function equalsCaseFolded(
  entry: string,
  foldedTarget: string,
  targetHasNonAscii: boolean,
): boolean {
  if (!targetHasNonAscii && !hasNonAscii(entry)) {
    if (entry.length !== foldedTarget.length) return false
    for (let i = 0; i < entry.length; i++) {
      const code = entry.charCodeAt(i)
      const folded = code >= 65 && code <= 90 ? code | 32 : code
      if (folded !== foldedTarget.charCodeAt(i)) return false
    }
    return true
  }
  return foldCaseKey(entry) === foldedTarget
}

function nextPow2(min: number): number {
  let size = 64
  while (size < min) size <<= 1
  return size
}

interface CompactFoldIndex {
  /** Original string references (never lowercased copies). */
  readonly entries: readonly string[]
  /** Open-addressing table storing `entryIndex + 1` (0 = empty); null for small linear arrays. */
  readonly table: Int32Array | null
}

const EMPTY_INDEX: CompactFoldIndex = { entries: [], table: null }

function buildCompactFoldIndex(entries: readonly string[]): CompactFoldIndex {
  if (entries.length === 0) return EMPTY_INDEX
  if (entries.length <= LINEAR_SET_LIMIT) {
    return { entries, table: null }
  }
  const capacity = nextPow2(entries.length * 2)
  const mask = capacity - 1
  const table = new Int32Array(capacity)
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    const entryNonAscii = hasNonAscii(entry)
    const folded = entryNonAscii ? entry.normalize('NFC').toLowerCase() : null
    let slot = hashFolded(entry) & mask
    while (true) {
      const existing = table[slot]!
      if (existing === 0) {
        table[slot] = i + 1
        break
      }
      const prev = entries[existing - 1]!
      const same =
        folded !== null
          ? equalsCaseFolded(prev, folded, hasNonAscii(folded))
          : !hasNonAscii(prev) &&
            prev.length === entry.length &&
            equalsCaseFoldedAsciiPair(prev, entry)
      if (same) break
      slot = (slot + 1) & mask
    }
  }
  return { entries, table }
}

function equalsCaseFoldedAsciiPair(a: string, b: string): boolean {
  for (let i = 0; i < a.length; i++) {
    const ca = a.charCodeAt(i)
    const cb = b.charCodeAt(i)
    const fa = ca >= 65 && ca <= 90 ? ca | 32 : ca
    const fb = cb >= 65 && cb <= 90 ? cb | 32 : cb
    if (fa !== fb) return false
  }
  return true
}

function lookupCompactIndex(
  index: CompactFoldIndex,
  foldedTarget: string,
  targetHasNonAscii: boolean,
): string | null {
  const { entries, table } = index
  if (entries.length === 0) return null
  if (table === null) {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!
      if (equalsCaseFolded(entry, foldedTarget, targetHasNonAscii)) return entry
    }
    return null
  }
  const mask = table.length - 1
  let slot = hashFolded(foldedTarget) & mask
  while (true) {
    const existing = table[slot]!
    if (existing === 0) return null
    const entry = entries[existing - 1]!
    if (equalsCaseFolded(entry, foldedTarget, targetHasNonAscii)) return entry
    slot = (slot + 1) & mask
  }
}

const sparseSetCache = new WeakMap<ReadonlySet<string>, CompactFoldIndex>()
const compactListCache = new WeakMap<readonly string[], CompactFoldIndex>()

function sparseSetIndex(set: ReadonlySet<string>): CompactFoldIndex {
  const cached = sparseSetCache.get(set)
  if (cached) return cached
  const mixed: string[] = []
  for (const entry of set) {
    if (needsCaseFold(entry)) mixed.push(entry)
  }
  const built = buildCompactFoldIndex(mixed)
  sparseSetCache.set(set, built)
  return built
}

function compactListIndex(list: readonly string[]): CompactFoldIndex {
  const cached = compactListCache.get(list)
  if (cached) return cached
  const built = buildCompactFoldIndex(list)
  compactListCache.set(list, built)
  return built
}

/**
 * Resolves `target` in `set` using exact match first, then optional NFC map, and finally
 * case-insensitive + NFC matching when `caseInsensitive` is true, without duplicating lowercase
 * copies of all paths in `set`.
 */
export function lookupPathInSet(
  set: ReadonlySet<string> | undefined,
  normalizedMap: ReadonlyMap<string, string> | undefined,
  target: string,
  caseInsensitive: boolean,
): string | null {
  if (!set || set.size === 0) return null
  if (set.has(target)) return target
  const nonAscii = hasNonAscii(target)
  if (nonAscii) {
    const nfc = target.normalize('NFC')
    if (nfc !== target && set.has(nfc)) return nfc
    const normalized = normalizedMap?.get(nfc)
    if (normalized !== undefined) return normalized
  }
  if (!caseInsensitive) return null
  const folded = foldCaseKey(target)
  if (folded !== target && set.has(folded)) return folded
  const foldedNonAscii = nonAscii && hasNonAscii(folded)
  if (set.size <= LINEAR_SET_LIMIT) {
    for (const entry of set) {
      if (equalsCaseFolded(entry, folded, foldedNonAscii)) return entry
    }
    return null
  }
  return lookupCompactIndex(sparseSetIndex(set), folded, foldedNonAscii)
}

/**
 * Resolves `target` in `list` using exact match first, then optional NFC map, and finally
 * case-insensitive + NFC matching when `caseInsensitive` is true, without allocating a full
 * lowercased `Map<string, string>`.
 */
export function lookupPathInList(
  list: readonly string[] | undefined,
  normalizedMap: ReadonlyMap<string, string> | undefined,
  target: string,
  caseInsensitive: boolean,
): string | null {
  if (!list || list.length === 0) return null
  if (list.includes(target)) return target
  const nonAscii = hasNonAscii(target)
  if (nonAscii) {
    const nfc = target.normalize('NFC')
    if (nfc !== target && list.includes(nfc)) return nfc
    const normalized = normalizedMap?.get(nfc)
    if (normalized !== undefined) return normalized
  }
  if (!caseInsensitive) return null
  const folded = foldCaseKey(target)
  const foldedNonAscii = nonAscii && hasNonAscii(folded)
  if (list.length <= LINEAR_LIST_LIMIT) {
    for (let i = 0; i < list.length; i++) {
      const entry = list[i]!
      if (equalsCaseFolded(entry, folded, foldedNonAscii)) return entry
    }
    return null
  }
  return lookupCompactIndex(compactListIndex(list), folded, foldedNonAscii)
}
