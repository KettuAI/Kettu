// A workbook's and a sheet's protection as Excel writes it, by attribute. Kettu does not enforce
// it; it is kept so that a file saved back is still protected, by the same password.

const PASSWORD = ['algorithmName', 'hashValue', 'saltValue', 'spinCount']

export const SHEET_PROTECTION: readonly string[] = [
  'password',
  ...PASSWORD,
  ...['sheet', 'objects', 'scenarios', 'formatCells', 'formatColumns', 'formatRows'],
  ...['insertColumns', 'insertRows', 'insertHyperlinks', 'deleteColumns', 'deleteRows'],
  ...['selectLockedCells', 'sort', 'autoFilter', 'pivotTables', 'selectUnlockedCells'],
]

const ofBook = (kind: string) =>
  ['Password', 'PasswordCharacterSet', 'AlgorithmName', 'HashValue', 'SaltValue', 'SpinCount'].map(
    (name) => `${kind}${name}`,
  )

export const BOOK_PROTECTION: readonly string[] = [
  ...['lockStructure', 'lockWindows', 'lockRevision'],
  ...ofBook('workbook'),
  ...ofBook('revisions'),
]

export type Protection = Record<string, string>

/** Whether `value` is a protection of `names` alone, in characters that mean nothing to XML. */
export function isProtection(value: unknown, names: readonly string[]): value is Protection {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.entries(value).every(
      ([name, text]) =>
        names.includes(name) && typeof text === 'string' && /^[\w+/=. -]{0,1000}$/.test(text),
    )
  )
}
