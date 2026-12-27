import { describe, expect, it } from 'vitest'
import { isAbsolutePath } from '../paths'
import { normalizeMigrationPath } from './paths'

describe('normalizeMigrationPath (#12490)', () => {
  it('promotes bare Windows drive letters to X:\\ and preserves trailing backslash on drive roots', () => {
    expect(normalizeMigrationPath('D:', 'win32')).toBe('D:\\')
    expect(normalizeMigrationPath('d:', 'win32')).toBe('d:\\')
    expect(normalizeMigrationPath(' D: ', 'win32')).toBe('D:\\')
    expect(normalizeMigrationPath('D:\\', 'win32')).toBe('D:\\')
    expect(normalizeMigrationPath('D:/', 'win32')).toBe('D:\\')
    expect(normalizeMigrationPath('D:\\\\', 'win32')).toBe('D:\\')
    expect(normalizeMigrationPath('/d%3A', 'win32')).toBe('D:\\')
    expect(isAbsolutePath(normalizeMigrationPath('D:', 'win32'), 'win32')).toBe(true)
    expect(isAbsolutePath(normalizeMigrationPath('D:\\', 'win32'), 'win32')).toBe(true)
  })

  it('trims trailing separators on non-root Windows paths while preserving UNC and POSIX roots', () => {
    expect(normalizeMigrationPath('D:\\projects\\app\\', 'win32')).toBe('D:\\projects\\app')
    expect(normalizeMigrationPath('D:\\projects\\app///', 'win32')).toBe('D:\\projects\\app')
    expect(normalizeMigrationPath('\\\\server\\share\\', 'win32')).toBe('\\\\server\\share\\')
    expect(normalizeMigrationPath('\\\\server\\share\\repo\\', 'win32')).toBe(
      '\\\\server\\share\\repo',
    )
    expect(normalizeMigrationPath('/', 'darwin')).toBe('/')
    expect(normalizeMigrationPath('/Users/dev/app', 'darwin')).toBe('/Users/dev/app')
  })
})
