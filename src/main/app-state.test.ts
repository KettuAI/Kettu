import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppStateStore } from './app-state'
import { forgetUnread, retryUnread } from './unread-files'

const CAN_TEST_CHMOD = process.platform !== 'win32' && process.getuid?.() !== 0
const tempDirs: string[] = []
const lockedPaths: Array<{ path: string; mode: number }> = []

afterEach(async () => {
  for (const { path, mode } of lockedPaths.splice(0).reverse()) {
    await chmod(path, mode).catch(() => {})
    forgetUnread(path)
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('AppStateStore local rollout and beta fields', () => {
  it('auto-initializes rolloutSeed once on fresh load and preserves it across reloads', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-app-state-'))
    tempDirs.push(dir)

    const store1 = await AppStateStore.load(dir)
    const seed = store1.get().rolloutSeed
    expect(seed).toMatch(/^[0-9a-f]{32}$/)
    expect(store1.get().versionActiveMinutes).toBeNull()
    expect(store1.get().dismissedBetaPromptVersion).toBeNull()
    await store1.flush()

    const persisted = JSON.parse(await readFile(join(dir, 'app-state.json'), 'utf8')) as Record<
      string,
      unknown
    >
    expect(persisted.rolloutSeed).toBe(seed)

    const store2 = await AppStateStore.load(dir)
    expect(store2.get().rolloutSeed).toBe(seed)
    await store2.flush()
  })

  it('loads legacy app-state.json lacking rollout and beta fields without quarantining', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-app-state-legacy-'))
    tempDirs.push(dir)

    await writeFile(
      join(dir, 'app-state.json'),
      JSON.stringify({
        version: 1,
        lastRunVersion: '0.1.60',
        dismissedUpdate: '0.1.61',
        skippedUpdate: '0.1.62',
      }),
      'utf8',
    )

    const store = await AppStateStore.load(dir)
    expect(store.get().lastRunVersion).toBe('0.1.60')
    expect(store.get().dismissedUpdate).toBe('0.1.61')
    expect(store.get().skippedUpdate).toBe('0.1.62')
    expect(store.get().rolloutSeed).toMatch(/^[0-9a-f]{32}$/)
    expect(store.get().versionActiveMinutes).toBeNull()
    expect(store.get().dismissedBetaPromptVersion).toBeNull()
    await store.flush()
  })

  it('persists and reloads versionActiveMinutes, dismissedBetaPromptVersion, and betaPromptSnooze', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-app-state-beta-'))
    tempDirs.push(dir)

    const store1 = await AppStateStore.load(dir)
    store1.update({
      versionActiveMinutes: { version: '0.2.0', minutes: 45 },
      dismissedBetaPromptVersion: '0.2.0',
      betaPromptSnooze: { version: '0.2.0', untilMinutes: 75 },
    })
    await store1.flush()

    const store2 = await AppStateStore.load(dir)
    expect(store2.get().versionActiveMinutes).toEqual({ version: '0.2.0', minutes: 45 })
    expect(store2.get().dismissedBetaPromptVersion).toBe('0.2.0')
    expect(store2.get().betaPromptSnooze).toEqual({ version: '0.2.0', untilMinutes: 75 })
    await store2.flush()
  })

  it('persists and reloads dismissedBrowserExtensionUpdate', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-app-state-ext-'))
    tempDirs.push(dir)

    const store1 = await AppStateStore.load(dir)
    expect(store1.get().dismissedBrowserExtensionUpdate).toBeNull()
    store1.update({ dismissedBrowserExtensionUpdate: '0.1.3' })
    await store1.flush()

    const store2 = await AppStateStore.load(dir)
    expect(store2.get().dismissedBrowserExtensionUpdate).toBe('0.1.3')
    store2.update({ dismissedBrowserExtensionUpdate: null })
    await store2.flush()

    const store3 = await AppStateStore.load(dir)
    expect(store3.get().dismissedBrowserExtensionUpdate).toBeNull()
    await store3.flush()
  })

  it('remembers that the window local storage moved, and that an older file never did', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-app-state-moved-'))
    tempDirs.push(dir)

    const store1 = await AppStateStore.load(dir)
    expect(store1.get().localStateMoved).toBe(false)
    store1.update({ localStateMoved: true })
    await store1.flush()

    const store2 = await AppStateStore.load(dir)
    expect(store2.get().localStateMoved).toBe(true)
    await store2.flush()
  })

  it('persists and reloads lastSignedOut and drops malformed values safely', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-app-state-signout-'))
    tempDirs.push(dir)

    const store1 = await AppStateStore.load(dir)
    expect(store1.get().lastSignedOut).toBeNull()
    store1.update({ lastSignedOut: { reason: 'reused', at: 1_700_000_000_000 } })
    await store1.flush()

    const store2 = await AppStateStore.load(dir)
    expect(store2.get().lastSignedOut).toEqual({ reason: 'reused', at: 1_700_000_000_000 })
    store2.update({ lastSignedOut: null })
    await store2.flush()

    const store3 = await AppStateStore.load(dir)
    expect(store3.get().lastSignedOut).toBeNull()
    await store3.flush()

    await writeFile(
      join(dir, 'app-state.json'),
      JSON.stringify({
        version: 1,
        lastRunVersion: '0.1.85',
        dismissedUpdate: null,
        skippedUpdate: null,
        lastSignedOut: { reason: 'unknown-reason', at: 1_700_000_000_000 },
      }),
      'utf8',
    )
    const store4 = await AppStateStore.load(dir)
    expect(store4.get().lastSignedOut).toBeNull()
    await store4.flush()
  })

  it('keeps the last Stable check across reloads and drops a malformed one', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-app-state-check-'))
    tempDirs.push(dir)

    const store1 = await AppStateStore.load(dir)
    store1.update({ stableCheck: { at: 1_700_000_000_000, latest: '0.1.96' } })
    await store1.flush()
    const store2 = await AppStateStore.load(dir)
    expect(store2.get().stableCheck).toEqual({ at: 1_700_000_000_000, latest: '0.1.96' })
    await store2.flush()

    await writeFile(
      join(dir, 'app-state.json'),
      JSON.stringify({
        version: 1,
        lastRunVersion: '0.1.96',
        dismissedUpdate: null,
        skippedUpdate: null,
        stableCheck: { at: 'today', latest: '0.1.96' },
      }),
      'utf8',
    )
    const store3 = await AppStateStore.load(dir)
    expect(store3.get().stableCheck).toBeNull()
    expect(store3.get().lastRunVersion).toBe('0.1.96')
    await store3.flush()
  })

  it('drops malformed versionActiveMinutes and regenerates invalid rolloutSeed safely', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-app-state-malformed-'))
    tempDirs.push(dir)

    await writeFile(
      join(dir, 'app-state.json'),
      JSON.stringify({
        version: 1,
        lastRunVersion: '0.1.70',
        dismissedUpdate: null,
        skippedUpdate: null,
        rolloutSeed: 'not-valid-hex',
        versionActiveMinutes: { version: '0.1.70', minutes: -5 },
        dismissedBetaPromptVersion: '0.1.71',
        betaPromptSnooze: { version: '0.1.70', untilMinutes: 0 },
      }),
      'utf8',
    )

    const store = await AppStateStore.load(dir)
    expect(store.get().lastRunVersion).toBe('0.1.70')
    expect(store.get().rolloutSeed).toMatch(/^[0-9a-f]{32}$/)
    expect(store.get().versionActiveMinutes).toBeNull()
    expect(store.get().dismissedBetaPromptVersion).toBe('0.1.71')
    expect(store.get().betaPromptSnooze).toBeNull()
    await store.flush()
  })

  it.skipIf(!CAN_TEST_CHMOD)(
    'retains held updates and rolloutSeed across chmod 000 unread recovery and persists them',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kettu-app-state-held-'))
      tempDirs.push(dir)
      const statePath = join(dir, 'app-state.json')
      await writeFile(
        statePath,
        JSON.stringify({
          version: 1,
          lastRunVersion: '0.1.109',
          dismissedUpdate: null,
          skippedUpdate: '0.1.108',
          rolloutSeed: null,
        }),
        'utf8',
      )
      lockedPaths.push({ path: statePath, mode: 0o644 })
      await chmod(statePath, 0o000)

      const store = await AppStateStore.load(dir)
      const heldSeed = store.get().rolloutSeed
      expect(heldSeed).toMatch(/^[0-9a-f]{32}$/)
      store.update({ dismissedUpdate: '0.1.110' })
      await store.flush()

      await chmod(statePath, 0o644)
      expect(await retryUnread()).toEqual([])
      expect(store.get()).toMatchObject({
        lastRunVersion: '0.1.109',
        skippedUpdate: '0.1.108',
        dismissedUpdate: '0.1.110',
        rolloutSeed: heldSeed,
      })
      await store.flush()

      const reloaded = await AppStateStore.load(dir)
      expect(reloaded.get()).toMatchObject({
        lastRunVersion: '0.1.109',
        skippedUpdate: '0.1.108',
        dismissedUpdate: '0.1.110',
        rolloutSeed: heldSeed,
      })
      await reloaded.flush()
    },
  )
})
