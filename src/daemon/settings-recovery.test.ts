// Unit tests for daemon unreadable settings.json recovery (#12383).

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RELAY_MODE_ENV } from '@shared/remote/own-relay'
import type { SettingsFile } from '@shared/settings'
import type { SettingsSection } from '../main/settings-schema'
import { SettingsStore } from '../main/settings'
import { forgetUnread } from '../main/unread-files'
import { DIRECT_LISTEN_ENV, DIRECT_PORT_ENV, WEB_REMOTE_ADMIN_ENV } from './env-settings'
import { createDaemonSettingsRecovery } from './settings-recovery'

const tempDirs: string[] = []
const unreadPaths: string[] = []

afterEach(async () => {
  for (const file of unreadPaths.splice(0)) forgetUnread(file)
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  unreadPaths.push(path.join(dir, 'settings.json'))
  return dir
}

const silentLog = { info() {}, warn() {}, error() {} }

describe('daemon unread settings recovery (#12383)', () => {
  it('recovers unread settings.json periodically, re-applies daemon env overrides, and emits one consolidated broadcast', async () => {
    const dir = await makeTempDir('kettu-settings-recover-periodic-')
    const settingsPath = path.join(dir, 'settings.json')
    // Start with a directory at settings.json so SettingsStore.load enters unread mode portably.
    await mkdir(settingsPath, { recursive: true, mode: 0o700 })

    const store = await SettingsStore.load(dir)
    expect(store.unread).toBe(true)

    const env: NodeJS.ProcessEnv = {
      [DIRECT_PORT_ENV]: '43210',
      [DIRECT_LISTEN_ENV]: 'lo',
      [WEB_REMOTE_ADMIN_ENV]: 'on',
      [RELAY_MODE_ENV]: 'auto',
    }
    const recovery = createDaemonSettingsRecovery({
      settings: store,
      dataPath: dir,
      env,
      log: silentLog,
      intervalMs: 30,
      isStopping: () => false,
    })

    const broadcasts: Array<{ settings: SettingsFile; sections: Set<SettingsSection> }> = []
    recovery.onChange((next, changed) => {
      broadcasts.push({ settings: structuredClone(next), sections: new Set(changed) })
    })

    recovery.start()
    try {
      // While still unreadable, no broadcasts occur and store stays unread.
      await new Promise((resolve) => setTimeout(resolve, 80))
      expect(store.unread).toBe(true)
      expect(broadcasts).toHaveLength(0)

      // Replace the unreadable directory with a real saved settings.json whose values conflict with env.
      await rm(settingsPath, { recursive: true, force: true })
      await writeFile(
        settingsPath,
        JSON.stringify({
          version: 1,
          proxy: { mode: 'custom', url: 'http://127.0.0.1:8888', noProxy: 'localhost' },
          remote: {
            enabled: false,
            relayMode: 'priority',
            webRemoteAdmin: false,
            direct: { enabled: true, port: 55555, listen: null },
          },
        }),
        'utf8',
      )

      await vi.waitFor(() => expect(store.unread).toBe(false), { timeout: 2_000 })

      // Must emit exactly ONE consolidated broadcast with BOTH disk settings and re-applied env overrides.
      expect(broadcasts).toHaveLength(1)
      const [{ settings: finalSettings, sections }] = broadcasts
      expect(finalSettings.unread).toBeUndefined()
      expect(finalSettings.proxy).toEqual({
        mode: 'custom',
        url: 'http://127.0.0.1:8888',
        noProxy: 'localhost',
      })
      expect(finalSettings.remote.enabled).toBe(true)
      expect(finalSettings.remote.direct.port).toBe(43210)
      expect(finalSettings.remote.direct.listen).toEqual([{ interface: 'lo' }])
      expect(finalSettings.remote.webRemoteAdmin).toBe(true)
      expect(finalSettings.remote.relayMode).toBe('auto')
      expect(sections.has('proxy')).toBe(true)
      expect(sections.has('remote')).toBe(true)
      expect(store.cannotSaveReason).toBeNull()

      // Subsequent user updates persist cleanly and are not overwritten by recovery.
      store.update({ remote: { direct: { port: 44444 } } })
      await store.flush()
      const saved = JSON.parse(await readFile(settingsPath, 'utf8')) as SettingsFile
      expect(saved.remote.direct.port).toBe(44444)
      expect(saved.proxy).toEqual({
        mode: 'custom',
        url: 'http://127.0.0.1:8888',
        noProxy: 'localhost',
      })
    } finally {
      recovery.stop()
    }
  })

  it('re-evaluates invalid KETTU_DIRECT_LISTEN safely on recovery without transiently exposing listen: null', async () => {
    const dir = await makeTempDir('kettu-settings-recover-listen-')
    const settingsPath = path.join(dir, 'settings.json')
    await mkdir(settingsPath, { recursive: true, mode: 0o700 })

    const store = await SettingsStore.load(dir)
    const recovery = createDaemonSettingsRecovery({
      settings: store,
      dataPath: dir,
      env: { [DIRECT_LISTEN_ENV]: '0.0.0.0' },
      log: silentLog,
      isStopping: () => false,
    })
    expect(recovery.directListenBlockedByInvalidEnv).toBe(true)

    const observedBlockedStates: boolean[] = []
    recovery.onChange(() => {
      observedBlockedStates.push(recovery.directListenBlockedByInvalidEnv)
    })

    // Recover a settings file with listen: null -> must stay fail-closed during broadcast.
    await rm(settingsPath, { recursive: true, force: true })
    await writeFile(
      settingsPath,
      JSON.stringify({
        version: 1,
        remote: { direct: { enabled: true, port: 51000, listen: null } },
      }),
      'utf8',
    )

    expect(await recovery.retryNow()).toBe(true)
    expect(recovery.directListenBlockedByInvalidEnv).toBe(true)
    expect(observedBlockedStates).toEqual([true])

    // When recovered file has an explicit saved listen list, invalid env keeps it unblocked.
    const dir2 = await makeTempDir('kettu-settings-recover-listen-saved-')
    const settingsPath2 = path.join(dir2, 'settings.json')
    await mkdir(settingsPath2, { recursive: true, mode: 0o700 })
    const store2 = await SettingsStore.load(dir2)
    const recovery2 = createDaemonSettingsRecovery({
      settings: store2,
      dataPath: dir2,
      env: { [DIRECT_LISTEN_ENV]: '0.0.0.0' },
      log: silentLog,
      isStopping: () => false,
    })
    expect(recovery2.directListenBlockedByInvalidEnv).toBe(true)

    await rm(settingsPath2, { recursive: true, force: true })
    await writeFile(
      settingsPath2,
      JSON.stringify({
        version: 1,
        remote: { direct: { enabled: true, port: 51000, listen: [{ address: '127.0.0.1' }] } },
      }),
      'utf8',
    )

    expect(await recovery2.retryNow()).toBe(true)
    expect(recovery2.directListenBlockedByInvalidEnv).toBe(false)
    expect(store2.get().remote.direct.listen).toEqual([{ address: '127.0.0.1' }])
  })

  it('coalesces concurrent retryNow calls and skips recovery when stopping', async () => {
    const dir = await makeTempDir('kettu-settings-recover-singleflight-')
    const settingsPath = path.join(dir, 'settings.json')
    await mkdir(settingsPath, { recursive: true, mode: 0o700 })

    const store = await SettingsStore.load(dir)
    let retryCalls = 0
    let stopping = false
    const recovery = createDaemonSettingsRecovery({
      settings: store,
      dataPath: dir,
      env: {},
      log: silentLog,
      isStopping: () => stopping,
      retryUnread: async () => {
        retryCalls++
        await new Promise((resolve) => setTimeout(resolve, 40))
        await store.retry()
        return []
      },
    })

    await rm(settingsPath, { recursive: true, force: true })
    await writeFile(settingsPath, JSON.stringify({ version: 1 }), 'utf8')

    const results = await Promise.all([
      recovery.retryNow(),
      recovery.retryNow(),
      recovery.retryNow(),
    ])
    expect(results).toEqual([true, true, true])
    expect(retryCalls).toBe(1)

    // Stopping daemon never invokes retryUnread.
    const dir2 = await makeTempDir('kettu-settings-recover-stopping-')
    await mkdir(path.join(dir2, 'settings.json'), { recursive: true, mode: 0o700 })
    const store2 = await SettingsStore.load(dir2)
    stopping = true
    let calledWhileStopping = false
    const recovery2 = createDaemonSettingsRecovery({
      settings: store2,
      dataPath: dir2,
      env: {},
      log: silentLog,
      isStopping: () => stopping,
      canReadSettings: async () => true,
      retryUnread: async () => {
        calledWhileStopping = true
        return []
      },
    })
    expect(await recovery2.retryNow()).toBe(false)
    expect(calledWhileStopping).toBe(false)
  })
})
