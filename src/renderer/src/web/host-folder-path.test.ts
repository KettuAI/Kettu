import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PathCompletion } from '@shared/remote/host-admin'
import {
  askPlaces,
  completing,
  createCompleter,
  placeAt,
  placesOf,
  suggestionsOf,
  typedProblem,
} from './host-folder-path'

function found(folder: string, ...names: string[]): PathCompletion {
  return {
    folder,
    entries: names.map((name) => ({ name, kind: 'folder', executable: false })),
    exact: null,
  }
}

describe('completing', () => {
  it('takes full and home paths, with the spaces their names hold', () => {
    for (const path of ['/', '/srv/my app ', '/数据/项目/', '~', '~/co']) {
      expect(completing(path, 'linux')).toBe(path)
    }
    for (const path of ['C:\\', 'D:/co', '~\\co', '\\\\nas\\team\\a']) {
      expect(completing(path, 'win32')).toBe(path)
    }
    expect(completing('  /srv', 'linux')).toBe('/srv')
  })

  it('waits for a path the host can complete', () => {
    for (const path of ['', 'srv', '~other', '"/srv', 'C:\\x']) {
      expect(completing(path, 'linux')).toBeNull()
    }
    for (const path of ['', 'C:', '\\\\nas', '\\\\nas\\te', '/srv']) {
      expect(completing(path, 'win32')).toBeNull()
    }
  })
})

describe('suggestionsOf', () => {
  it('lists folders only, hidden ones once a dot is typed', () => {
    const completion = found('/srv', '.git', 'my app')
    completion.entries.push({ name: 'notes.txt', kind: 'file', executable: false })
    completion.entries[1]!.repo = true
    expect(suggestionsOf('/srv/', completion, 'linux')).toEqual([
      { name: 'my app', path: '/srv/my app', repo: true },
    ])
    expect(suggestionsOf('/srv/.', completion, 'linux').map((f) => f.name)).toContain('.git')
    expect(suggestionsOf('D:\\', found('D:\\', '项目'), 'win32')[0]!.path).toBe('D:\\项目')
  })
})

describe('typedProblem', () => {
  const folder = { kind: 'folder', executable: false } as const

  it('says which of the three a path fails on', () => {
    expect(typedProblem({ ...found('/srv'), exact: folder })).toBeNull()
    expect(typedProblem({ ...found('/srv'), error: 'missing' })).toBe('missing')
    expect(typedProblem({ ...found('/srv'), exact: folder, error: 'denied' })).toBe('denied')
    const file = { ...folder, kind: 'file' } as const
    expect(typedProblem({ ...found('/a.txt'), exact: file, error: 'missing' })).toBe('notFolder')
  })

  it('takes an older host that names no error', () => {
    expect(typedProblem(found('/gone'))).toBe('missing')
  })
})

describe('askPlaces', () => {
  it('leaves an older host unasked, and goes on without an answer', async () => {
    const ask = vi.fn(() => Promise.reject(new Error('Unknown method')))
    await expect(askPlaces(false, ask)).resolves.toBeNull()
    expect(ask).not.toHaveBeenCalled()
    await expect(askPlaces(true, ask)).resolves.toBeNull()
  })
})

describe('createCompleter', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('drops the late answer to an older text', async () => {
    const waiting = new Map<string, (completion: PathCompletion) => void>()
    const answer = vi.fn()
    const completer = createCompleter(
      (typed) => new Promise((resolve) => waiting.set(typed, resolve)),
      answer,
    )
    completer.type('/a')
    await vi.advanceTimersByTimeAsync(200)
    completer.type('/ab')
    await vi.advanceTimersByTimeAsync(200)
    waiting.get('/ab')!(found('/', 'abc'))
    waiting.get('/a')!(found('/', 'a', 'abc'))
    await vi.advanceTimersByTimeAsync(0)
    expect(answer.mock.calls).toEqual([['/ab', found('/', 'abc')]])
  })

  it('asks once for text typed in one go, and answers null when the host fails', async () => {
    const ask = vi.fn(() => Promise.reject(new Error('lost')))
    const answer = vi.fn()
    const completer = createCompleter(ask, answer)
    completer.type('/a')
    completer.type('/ab')
    await vi.advanceTimersByTimeAsync(200)
    expect(ask.mock.calls).toEqual([['/ab']])
    expect(answer.mock.calls).toEqual([['/ab', null]])
    completer.type('/abc')
    completer.stop()
    await vi.advanceTimersByTimeAsync(200)
    expect(ask).toHaveBeenCalledTimes(1)
  })
})

describe('places', () => {
  it('starts with home and the root, before and without an answer', () => {
    expect(placesOf(null, 'linux').map((place) => place.path)).toEqual(['~/', '/'])
    expect(placesOf(null, 'win32').map((place) => place.path)).toEqual(['~\\'])
  })

  it('finds the innermost place a folder is in', () => {
    const linux = placesOf(
      { home: '/home/me', volumes: [{ name: 'data', path: '/mnt/data' }] },
      'linux',
    )
    expect(placeAt(linux, '/mnt/data/x', 'linux')?.name).toBe('data')
    expect(placeAt(linux, '/mnt/database', 'linux')?.kind).toBe('root')
    expect(placeAt(linux, '/home/me', 'linux')?.kind).toBe('home')
    const windows = placesOf(
      { home: 'C:\\Users\\me', volumes: [{ name: 'D:', path: 'D:\\' }] },
      'win32',
    )
    expect(placeAt(windows, 'd:/code', 'win32')?.name).toBe('D:')
    expect(placeAt(windows, '\\\\nas\\team', 'win32')).toBeNull()
  })
})
