// Where the app's data goes when Electron cannot name the account's appData folder.

import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { appDataPath } from './user-data'

function fakeApp(appData: string | null) {
  const set: Record<string, string> = {}
  return {
    set,
    getName: () => 'Kettu',
    getPath: (name: string) => {
      if (name === 'appData' && appData !== null) return appData
      throw new Error(`Failed to get '${name}' path`)
    },
    setPath: (name: string, path: string) => {
      set[name] = path
    },
  }
}

describe('appDataPath', () => {
  const roaming = join('/users/me', 'AppData', 'Roaming')

  it('takes the folder Electron names and moves nothing', () => {
    const app = fakeApp('/data')
    expect(appDataPath(app, '', { APPDATA: '/other' }, 'win32')).toBe('/data')
    expect(app.set).toEqual({})
  })

  it('falls back to the usual folder on Windows and keeps the data where it was', () => {
    const named = fakeApp(null)
    expect(appDataPath(named, '', { APPDATA: roaming }, 'win32')).toBe(roaming)
    expect(named.set).toEqual({ appData: roaming, userData: join(roaming, 'Kettu') })
    const unnamed = fakeApp(null)
    expect(appDataPath(unnamed, '', { USERPROFILE: '/users/me' }, 'win32')).toBe(roaming)
    expect(unnamed.set).toEqual(named.set)
  })

  it('leaves the folder of --user-data-dir alone', () => {
    const app = fakeApp(null)
    appDataPath(app, '/elsewhere', { APPDATA: roaming }, 'win32')
    expect(app.set).toEqual({ appData: roaming })
  })

  it('still fails where nothing names the folder', () => {
    expect(() => appDataPath(fakeApp(null), '', {}, 'win32')).toThrow('appData')
    expect(() => appDataPath(fakeApp(null), '', { APPDATA: roaming }, 'linux')).toThrow('appData')
  })
})
