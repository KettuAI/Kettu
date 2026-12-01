import { describe, expect, it } from 'vitest'
import { FOLDER_NAME_MAX_CHARS, normalizeFolderName, validateFolderName } from './folder-name'

describe('folder-name validation', () => {
  it('trims surrounding whitespace when normalizing', () => {
    expect(normalizeFolderName('  my-project  ')).toBe('my-project')
    expect(normalizeFolderName('\t\n  ')).toBe('')
  })

  it('accepts ordinary folder names on POSIX and Windows', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      expect(validateFolderName('my-project', platform)).toBeNull()
      expect(validateFolderName('app v2', platform)).toBeNull()
      expect(validateFolderName('.hidden', platform)).toBeNull()
      expect(validateFolderName('feature_1.2', platform)).toBeNull()
    }
  })

  it('rejects empty, blank, dot, path separators, NUL, control chars, and overly long names', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      expect(validateFolderName('', platform)).toBe('empty')
      expect(validateFolderName('   ', platform)).toBe('empty')
      expect(validateFolderName('.', platform)).toBe('dot')
      expect(validateFolderName('..', platform)).toBe('dot')
      expect(validateFolderName('a/b', platform)).toBe('separator')
      expect(validateFolderName('../escape', platform)).toBe('separator')
      expect(validateFolderName('a\\b', platform)).toBe('separator')
      expect(validateFolderName('bad\0name', platform)).toBe('nul')
      expect(validateFolderName('bad\nname', platform)).toBe('control')
      expect(validateFolderName('bad\tname', platform)).toBe('control')
      expect(validateFolderName('a'.repeat(FOLDER_NAME_MAX_CHARS + 1), platform)).toBe('tooLong')
    }
  })

  it('enforces Windows-specific reserved characters, trailing dots/spaces, and device names', () => {
    expect(validateFolderName('bad:name', 'win32')).toBe('windowsChars')
    expect(validateFolderName('bad*name', 'win32')).toBe('windowsChars')
    expect(validateFolderName('bad?name', 'win32')).toBe('windowsChars')
    expect(validateFolderName('bad<name>', 'win32')).toBe('windowsChars')
    expect(validateFolderName('bad|name', 'win32')).toBe('windowsChars')
    expect(validateFolderName('bad"name', 'win32')).toBe('windowsChars')
    expect(validateFolderName('trailing.', 'win32')).toBe('windowsTrailing')
    expect(validateFolderName('trailing ', 'win32')).toBe('windowsTrailing')
    expect(validateFolderName('CON', 'win32')).toBe('windowsReserved')
    expect(validateFolderName('nul.txt', 'win32')).toBe('windowsReserved')
    expect(validateFolderName('com1', 'win32')).toBe('windowsReserved')
    expect(validateFolderName('LPT9.log', 'win32')).toBe('windowsReserved')

    // POSIX allows characters and names that are reserved only on Windows.
    expect(validateFolderName('report:2026', 'linux')).toBeNull()
    expect(validateFolderName('CON', 'darwin')).toBeNull()
    expect(validateFolderName('v1.', 'linux')).toBeNull()
  })
})
