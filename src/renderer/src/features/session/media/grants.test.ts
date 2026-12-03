import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MediaGrant, MediaOpenResult } from '@shared/media'

const { hostMock } = vi.hoisted(() => ({
  hostMock: vi.fn(),
}))

vi.mock('@renderer/lib/host', () => ({
  host: (...args: unknown[]) => hostMock(...args),
}))

import {
  clearMediaGrantCache,
  forgetSessionMedia,
  invalidateAllMedia,
  invalidateMediaForProject,
  invalidateMediaForSession,
  openMedia,
  peekMedia,
  subscribeMedia,
  subscribeProjectMediaInvalidation,
} from './grants'

function grantOf(token: string, name: string, opts: Partial<MediaGrant> = {}): MediaOpenResult {
  const mtimeMs = opts.mtimeMs ?? 1_700_000_000_000
  const size = opts.size ?? 1024
  return {
    kind: 'granted',
    grant: {
      url: `kettu-media://${token}/${encodeURIComponent(name)}?v=${Math.trunc(mtimeMs)}`,
      kind: 'image',
      mimeType: 'image/jpeg',
      size,
      mtimeMs,
      version: opts.version ?? `${size}:${mtimeMs}:${mtimeMs}:aaaa`,
      width: 640,
      height: 480,
      ...opts,
    },
  }
}

describe('session media grant cache invalidation', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    hostMock.mockReset()
    clearMediaGrantCache()
  })

  afterEach(() => {
    clearMediaGrantCache()
    vi.useRealTimers()
  })

  it('reuses a cached grant until invalidated, then fetches the updated file at the same path', async () => {
    const v1 = grantOf('aaaaaaaaaaaaaaaaaaaaaaaaaa', 'qa-1.jpg', {
      mtimeMs: 1_700_000_001_000,
      version: '1024:1700000001000:1700000001000:1111',
    })
    const v2 = grantOf('bbbbbbbbbbbbbbbbbbbbbbbbbb', 'qa-1.jpg', {
      mtimeMs: 1_700_000_005_000,
      version: '1024:1700000005000:1700000005000:2222',
    })
    hostMock.mockResolvedValueOnce(v1).mockResolvedValueOnce(v2)

    const first = await openMedia('/work', 'qa-1.jpg', 'sess-1')
    const cached = await openMedia('/work', 'qa-1.jpg', 'sess-1')
    expect(first).toEqual(v1)
    expect(cached).toEqual(v1)
    expect(hostMock).toHaveBeenCalledTimes(1)

    // File is overwritten in place during the next turn.
    invalidateMediaForSession('sess-1')
    expect(peekMedia('/work', 'qa-1.jpg', 'sess-1')).toBeNull()

    const updated = await openMedia('/work', 'qa-1.jpg', 'sess-1')
    expect(updated).toEqual(v2)
    expect(hostMock).toHaveBeenCalledTimes(2)
    expect(peekMedia('/work', 'qa-1.jpg', 'sess-1')).toEqual(v2)
  })

  it('keeps the existing grant URL and avoids notifying subscribers when revalidation sees an unchanged file', async () => {
    const v1 = grantOf('aaaaaaaaaaaaaaaaaaaaaaaaaa', 'qa-1.jpg', {
      mtimeMs: 1_700_000_001_000,
      version: '1024:1700000001000:1700000001000:1111',
    })
    // Host mints a new token on re-open, but file version/mtime/size are identical.
    const v1NewToken = grantOf('cccccccccccccccccccccccccc', 'qa-1.jpg', {
      mtimeMs: 1_700_000_001_000,
      version: '1024:1700000001000:1700000001000:1111',
    })
    hostMock.mockResolvedValueOnce(v1).mockResolvedValueOnce(v1NewToken)

    const received: MediaOpenResult[] = []
    const unsubscribe = subscribeMedia('/work', 'qa-1.jpg', 'sess-1', (result) => {
      received.push(result)
    })

    const initial = await openMedia('/work', 'qa-1.jpg', 'sess-1')
    expect(initial).toEqual(v1)
    expect(received).toHaveLength(1)

    invalidateMediaForProject('/work')
    await vi.runAllTimersAsync()

    // Revalidated once, kept original URL, and did not fire a spurious subscriber update.
    expect(hostMock).toHaveBeenCalledTimes(2)
    expect(received).toHaveLength(1)
    expect(peekMedia('/work', 'qa-1.jpg', 'sess-1')).toEqual(v1)
    unsubscribe()
  })

  it('notifies mounted subscribers when an in-place edit changes the file and avoids duplicate fetches after a new mount revalidates', async () => {
    const v1 = grantOf('aaaaaaaaaaaaaaaaaaaaaaaaaa', 'qa-1.jpg', {
      mtimeMs: 1_700_000_001_000,
      version: '1024:1700000001000:1700000001000:1111',
    })
    const v2 = grantOf('bbbbbbbbbbbbbbbbbbbbbbbbbb', 'qa-1.jpg', {
      mtimeMs: 1_700_000_009_000,
      version: '2048:1700000009000:1700000009000:2222',
      size: 2048,
    })
    hostMock.mockResolvedValueOnce(v1).mockResolvedValueOnce(v2)

    const turn1Updates: MediaOpenResult[] = []
    const unsubscribe = subscribeMedia('/work', 'qa-1.jpg', 'sess-1', (result) => {
      turn1Updates.push(result)
    })

    await openMedia('/work', 'qa-1.jpg', 'sess-1')
    expect(turn1Updates).toEqual([v1])

    // Tool call finishes in Turn 2 and invalidates the session; Turn 2 mounts immediately before debounce fires.
    invalidateMediaForSession('sess-1')
    const turn2 = await openMedia('/work', 'qa-1.jpg', 'sess-1')
    expect(turn2).toEqual(v2)
    expect(turn1Updates).toEqual([v1, v2])

    // When the debounce timer later fires, the key is already at the latest version so no extra RPC occurs.
    await vi.runAllTimersAsync()
    expect(hostMock).toHaveBeenCalledTimes(2)
    unsubscribe()
  })

  it('revalidates mounted previews on project and global invalidations, and notifies project listeners', async () => {
    const v1 = grantOf('aaaaaaaaaaaaaaaaaaaaaaaaaa', 'diagram.png', {
      mtimeMs: 1_700_000_001_000,
      version: '100:1700000001000:1700000001000:aaaa',
    })
    const v2 = grantOf('bbbbbbbbbbbbbbbbbbbbbbbbbb', 'diagram.png', {
      mtimeMs: 1_700_000_002_000,
      version: '100:1700000002000:1700000002000:bbbb',
    })
    const v3 = grantOf('cccccccccccccccccccccccccc', 'diagram.png', {
      mtimeMs: 1_700_000_003_000,
      version: '100:1700000003000:1700000003000:cccc',
    })
    hostMock.mockResolvedValueOnce(v1).mockResolvedValueOnce(v2).mockResolvedValueOnce(v3)

    const updates: MediaOpenResult[] = []
    const projectNotified = vi.fn()
    const unsubMedia = subscribeMedia('/work', 'diagram.png', 'sess-1', (res) => updates.push(res))
    const unsubProject = subscribeProjectMediaInvalidation('/work', projectNotified)

    await openMedia('/work', 'diagram.png', 'sess-1')

    invalidateMediaForProject('/work')
    await vi.runAllTimersAsync()
    expect(updates).toEqual([v1, v2])
    expect(projectNotified).toHaveBeenCalledTimes(1)

    invalidateAllMedia()
    await vi.runAllTimersAsync()
    expect(updates).toEqual([v1, v2, v3])
    expect(projectNotified).toHaveBeenCalledTimes(2)

    unsubMedia()
    unsubProject()
  })

  it('guards against out-of-order responses so a slower stale request never overwrites a newer grant', async () => {
    let resolveStale!: (value: MediaOpenResult) => void
    let resolveFresh!: (value: MediaOpenResult) => void
    hostMock
      .mockImplementationOnce(
        () =>
          new Promise<MediaOpenResult>((resolve) => {
            resolveStale = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<MediaOpenResult>((resolve) => {
            resolveFresh = resolve
          }),
      )

    const p1 = openMedia('/work', 'qa-1.jpg', 'sess-1')
    invalidateMediaForSession('sess-1')
    const p2 = openMedia('/work', 'qa-1.jpg', 'sess-1')

    const v1 = grantOf('aaaaaaaaaaaaaaaaaaaaaaaaaa', 'qa-1.jpg', {
      mtimeMs: 1_700_000_001_000,
      version: '1024:1700000001000:1700000001000:1111',
    })
    const v2 = grantOf('bbbbbbbbbbbbbbbbbbbbbbbbbb', 'qa-1.jpg', {
      mtimeMs: 1_700_000_002_000,
      version: '1024:1700000002000:1700000002000:2222',
    })

    resolveFresh(v2)
    expect(await p2).toEqual(v2)

    resolveStale(v1)
    await p1

    expect(peekMedia('/work', 'qa-1.jpg', 'sess-1')).toEqual(v2)
  })

  it('distinguishes revalidate (preserves URL if unchanged) from fresh (always adopts new token) and tracks deleted/recreated files', async () => {
    const v1 = grantOf('aaaaaaaaaaaaaaaaaaaaaaaaaa', 'qa-1.jpg', {
      mtimeMs: 1_700_000_001_000,
      version: '1024:1700000001000:1700000001000:1111',
    })
    const v1SameMetaNewToken = grantOf('bbbbbbbbbbbbbbbbbbbbbbbbbb', 'qa-1.jpg', {
      mtimeMs: 1_700_000_001_000,
      version: '1024:1700000001000:1700000001000:1111',
    })
    const v1ForcedNewToken = grantOf('cccccccccccccccccccccccccc', 'qa-1.jpg', {
      mtimeMs: 1_700_000_001_000,
      version: '1024:1700000001000:1700000001000:1111',
    })
    const v2 = grantOf('dddddddddddddddddddddddddd', 'qa-1.jpg', {
      mtimeMs: 1_700_000_009_000,
      version: '2048:1700000009000:1700000009000:2222',
      size: 2048,
    })

    hostMock
      .mockResolvedValueOnce(v1)
      .mockResolvedValueOnce(v1SameMetaNewToken)
      .mockResolvedValueOnce(v1ForcedNewToken)
      .mockResolvedValueOnce({ kind: 'not_found' })
      .mockResolvedValueOnce(v2)

    const events: Array<{ result: MediaOpenResult; forced: boolean }> = []
    const unsubscribe = subscribeMedia('/work', 'qa-1.jpg', 'sess-1', (result, meta) => {
      events.push({ result, forced: meta.forced })
    })

    expect(await openMedia('/work', 'qa-1.jpg', 'sess-1')).toEqual(v1)

    // Explicit revalidate with unchanged disk file keeps original URL and does not notify.
    expect(await openMedia('/work', 'qa-1.jpg', 'sess-1', { revalidate: true })).toEqual(v1)
    expect(events).toHaveLength(1)

    // Forced fresh renewal (e.g. after a 404) adopts the new token URL even when metadata matches.
    expect(await openMedia('/work', 'qa-1.jpg', 'sess-1', { fresh: true })).toEqual(
      v1ForcedNewToken,
    )
    expect(events.at(-1)).toEqual({ result: v1ForcedNewToken, forced: true })

    // File deleted on disk notifies subscribers; recreating it later notifies them again.
    invalidateMediaForSession('sess-1')
    await vi.runAllTimersAsync()
    expect(events.at(-1)).toEqual({ result: { kind: 'not_found' }, forced: false })

    invalidateMediaForSession('sess-1')
    await vi.runAllTimersAsync()
    expect(events.at(-1)).toEqual({ result: v2, forced: false })

    unsubscribe()
    forgetSessionMedia('sess-1')
    expect(peekMedia('/work', 'qa-1.jpg', 'sess-1')).toBeNull()
  })
})
