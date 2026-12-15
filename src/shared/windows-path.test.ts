import { describe, expect, it } from 'vitest'
import { isWindowsUrlPathname, normalizeWindowsUrlPathname } from './windows-path'

describe('normalizeWindowsUrlPathname', () => {
  it('converts Windows URL drive pathnames into native drive paths', () => {
    expect(isWindowsUrlPathname('/C:/Users/Administrator/.gemini/AGENTS.md')).toBe(true)
    expect(normalizeWindowsUrlPathname('/C:/Users/Administrator/.gemini/AGENTS.md')).toBe(
      'C:\\Users\\Administrator\\.gemini\\AGENTS.md',
    )
    expect(normalizeWindowsUrlPathname('/c:/Users/Admin/repo/')).toBe('C:\\Users\\Admin\\repo')
    expect(normalizeWindowsUrlPathname('/d%3A/projects/my%20app/%E4%B8%AD%E6%96%87')).toBe(
      'D:\\projects\\my app\\中文',
    )
    expect(normalizeWindowsUrlPathname('/d%3a/projects/app/')).toBe('D:\\projects\\app')
    expect(normalizeWindowsUrlPathname('/d%3A')).toBe('D:\\')
    expect(normalizeWindowsUrlPathname('/d%3A/')).toBe('D:\\')
    expect(normalizeWindowsUrlPathname('/c:/a/b/../c/./file.ts')).toBe('C:\\a\\c\\file.ts')
    expect(normalizeWindowsUrlPathname('/c:%5CUsers%5CAdmin%5Cfile.md')).toBe(
      'C:\\Users\\Admin\\file.md',
    )
    expect(normalizeWindowsUrlPathname('/d%3A/projects/50%25%20off')).toBe('D:\\projects\\50% off')
    expect(normalizeWindowsUrlPathname('/d%3A/projects/100%done/bad%ZZ/%FF/%E0%A4%A')).toBe(
      'D:\\projects\\100%done\\bad%ZZ\\%FF\\%E0%A4%A',
    )
  })

  it('leaves native Windows, POSIX, UNC, relative, and file URI paths unchanged', () => {
    expect(isWindowsUrlPathname('C:\\Users\\Admin\\file.md')).toBe(false)
    expect(normalizeWindowsUrlPathname('D:\\projects\\100%20real')).toBe('D:\\projects\\100%20real')
    expect(normalizeWindowsUrlPathname('/Users/me/repo/README.md')).toBe('/Users/me/repo/README.md')
    expect(normalizeWindowsUrlPathname('/temp/report.xlsx')).toBe('/temp/report.xlsx')
    expect(normalizeWindowsUrlPathname('\\\\server\\share\\file.md')).toBe(
      '\\\\server\\share\\file.md',
    )
    expect(normalizeWindowsUrlPathname('//server/share/file.md')).toBe('//server/share/file.md')
    expect(normalizeWindowsUrlPathname('file:///C:/Users/Admin/file.md')).toBe(
      'file:///C:/Users/Admin/file.md',
    )
    expect(normalizeWindowsUrlPathname('src/index.ts')).toBe('src/index.ts')
    expect(normalizeWindowsUrlPathname('')).toBe('')
  })
})
