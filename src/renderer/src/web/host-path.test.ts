import { describe, expect, it } from 'vitest'
import { typedFolder } from './host-path'

describe('typedFolder', () => {
  it('takes full and home paths of a Unix host', () => {
    for (const path of ['/', '/srv/my app', '~', '~/code/']) {
      expect(typedFolder(path, 'linux')).toBe(path)
    }
  })

  it('takes drive, share and home paths of a Windows host', () => {
    for (const path of [
      'C:',
      'd:\\code',
      'D:/code',
      '\\\\nas\\team',
      '//nas/team',
      '~',
      '~\\code',
    ]) {
      expect(typedFolder(path, 'win32')).toBe(path)
    }
  })

  it('drops the spaces and quotes around a pasted path', () => {
    expect(typedFolder('  "C:\\Program Files" \n', 'win32')).toBe('C:\\Program Files')
    expect(typedFolder(" '/srv/my app' ", 'darwin')).toBe('/srv/my app')
  })

  it("refuses what is no full path on the host's own system", () => {
    for (const path of ['', '  ', 'code', './code', '~other', '~\\code', 'C:\\code']) {
      expect(typedFolder(path, 'linux')).toBeNull()
    }
    for (const path of ['', 'code', 'C:code', '/srv/app', '\\code', '~other']) {
      expect(typedFolder(path, 'win32')).toBeNull()
    }
  })
})
