import { describe, expect, it } from 'vitest'
import {
  FOLDER_NAME_MAX_CHARS,
  folderNameErrorMessage,
  normalizeFolderName,
  validateFolderName,
} from './folder-name'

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

  it('enforces UTF-8 byte limits on linux and UTF-16 code-unit limits on darwin and win32', () => {
    // 85 CJK chars = 255 UTF-8 bytes; 86 CJK chars = 258 UTF-8 bytes.
    // On macOS APFS (empirically verified), mkdir accepts up to 255 UTF-16 code units (255 CJK /
    // 765 UTF-8 bytes, or 127 emoji + 'a' / 255 UTF-16 units) and rejects 256 with ENAMETOOLONG.
    const cjk85 = '\u6f22'.repeat(85)
    const cjk86 = '\u6f22'.repeat(86)
    const cjk255 = '\u6f22'.repeat(255)
    const cjk256 = '\u6f22'.repeat(256)
    const emoji63 = '\u{1f98a}'.repeat(63) // 252 UTF-8 bytes, 126 UTF-16 units
    const emoji64 = '\u{1f98a}'.repeat(64) // 256 UTF-8 bytes, 128 UTF-16 units
    const emoji127 = '\u{1f98a}'.repeat(127) // 508 UTF-8 bytes, 254 UTF-16 units
    const emoji128 = '\u{1f98a}'.repeat(128) // 512 UTF-8 bytes, 256 UTF-16 units

    expect(validateFolderName(cjk85, 'linux')).toBeNull()
    expect(validateFolderName(cjk86, 'linux')).toBe('tooLong')
    expect(validateFolderName(emoji63, 'linux')).toBeNull()
    expect(validateFolderName(emoji64, 'linux')).toBe('tooLong')
    expect(folderNameErrorMessage('tooLong', 'linux')).toContain('UTF-8 bytes')

    for (const platform of ['darwin', 'win32'] as const) {
      expect(validateFolderName(cjk85, platform), platform).toBeNull()
      expect(validateFolderName(cjk86, platform), platform).toBeNull()
      expect(validateFolderName(cjk255, platform), platform).toBeNull()
      expect(validateFolderName(cjk256, platform), platform).toBe('tooLong')
      expect(validateFolderName(emoji127, platform), platform).toBeNull()
      expect(validateFolderName(emoji128, platform), platform).toBe('tooLong')
      expect(folderNameErrorMessage('tooLong', platform)).toContain('255')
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
    expect(validateFolderName('CONIN$', 'win32')).toBe('windowsReserved')
    expect(validateFolderName('CLOCK$.txt', 'win32')).toBe('windowsReserved')
    expect(validateFolderName('AUX .txt', 'win32')).toBe('windowsReserved')
    expect(validateFolderName('COM\u00b9', 'win32')).toBe('windowsReserved')

    // POSIX allows characters and names that are reserved only on Windows.
    expect(validateFolderName('report:2026', 'linux')).toBeNull()
    expect(validateFolderName('CON', 'darwin')).toBeNull()
    expect(validateFolderName('v1.', 'linux')).toBeNull()
  })
})
