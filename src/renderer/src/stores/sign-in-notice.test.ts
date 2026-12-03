import { afterEach, describe, expect, it, vi } from 'vitest'

function memoryStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial))
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
    removeItem: (key: string) => {
      store.delete(key)
    },
  }
}

describe('sign-in notice dismissals', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('persists dismissed agents, deduplicates repeats, and clears them once signed in again', async () => {
    const storage = memoryStorage()
    vi.stubGlobal('localStorage', storage)

    const { clearSignInDismissed, dismissSignIn, useSignInNotice } =
      await import('./sign-in-notice')

    expect(useSignInNotice.getState().dismissed).toEqual([])

    dismissSignIn(['claude-code', 'codex'])
    expect(useSignInNotice.getState().dismissed).toEqual(['claude-code', 'codex'])
    expect(JSON.parse(storage.getItem('kettu.sign-in-dismissed') ?? '[]')).toEqual([
      'claude-code',
      'codex',
    ])

    dismissSignIn(['claude-code', 'opencode'])
    expect(useSignInNotice.getState().dismissed).toEqual(['codex', 'claude-code', 'opencode'])

    clearSignInDismissed(['claude-code'])
    expect(useSignInNotice.getState().dismissed).toEqual(['codex', 'opencode'])
    expect(JSON.parse(storage.getItem('kettu.sign-in-dismissed') ?? '[]')).toEqual([
      'codex',
      'opencode',
    ])
  })

  it('restores saved dismissals on reload while ignoring invalid stored entries', async () => {
    const storage = memoryStorage({
      'kettu.sign-in-dismissed': JSON.stringify(['claude-code', 42, null, 'codex']),
    })
    vi.stubGlobal('localStorage', storage)

    const { useSignInNotice } = await import('./sign-in-notice')
    expect(useSignInNotice.getState().dismissed).toEqual(['claude-code', 'codex'])
  })
})
