import { describe, expect, it } from 'vitest'
import { coreProgram } from './core-program'

describe('whether kettu-core runs', () => {
  it('stays off in what users install until KETTU_CORE=1 turns it on', () => {
    expect(coreProgram({}, 'darwin', '/app/helpers')).toBeNull()
    expect(coreProgram({ KETTU_CORE: '1' }, 'darwin', '/app/helpers')).toBe(
      '/app/helpers/kettu-core',
    )
    expect(coreProgram({ KETTU_CORE: '1' }, 'win32', 'C:\\helpers')).toBe(
      'C:\\helpers\\kettu-core.exe',
    )
  })

  it('is on in development until KETTU_CORE=0 turns it off', () => {
    expect(coreProgram({}, 'linux', '/out/helpers', true)).toBe('/out/helpers/kettu-core')
    expect(coreProgram({ KETTU_CORE: '0' }, 'linux', '/out/helpers', true)).toBeNull()
    expect(coreProgram({ KETTU_CORE: '' }, 'linux', '/out/helpers', true)).toBeNull()
  })
})
