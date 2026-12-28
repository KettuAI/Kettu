// Unit tests for daemon settings-persistence guards and status warnings (#11701).

import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsStore } from '../main/settings'
import { SettingsError } from '../main/settings-schema'
import { ControlError } from './control'
import { runningReport, stoppedReport } from './report'
import {
  daemonSettingsStatusField,
  flushDaemonSettings,
  requireWritableDaemonSettings,
  saveDaemonSettings,
  stoppedSettingsWarning,
} from './settings-guard'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('daemon settings-guard (#11701)', () => {
  it('blocks writes before mutating when cannotSaveReason is set and converts validation or flush failures', async () => {
    let mutated = false
    await expect(
      saveDaemonSettings(
        {
          cannotSaveReason: 'Could not read settings.json; changes were not saved.',
          flush: async () => undefined,
        },
        () => {
          mutated = true
        },
      ),
    ).rejects.toMatchObject({
      name: 'ControlError',
      code: 'unavailable',
      message: 'Could not read settings.json; changes were not saved.',
    })
    expect(mutated).toBe(false)

    expect(() =>
      requireWritableDaemonSettings({
        cannotSaveReason:
          'settings.json comes from a newer version of Kettu; changes were not saved.',
      }),
    ).toThrow(ControlError)

    await expect(
      saveDaemonSettings({ cannotSaveReason: null, flush: async () => undefined }, () => {
        throw new SettingsError('bad value')
      }),
    ).rejects.toMatchObject({
      name: 'ControlError',
      code: 'invalid_params',
      message: 'bad value',
    })

    await expect(
      flushDaemonSettings({
        flush: async () => {
          throw new Error('EISDIR: illegal operation on a directory')
        },
      }),
    ).rejects.toMatchObject({
      name: 'ControlError',
      code: 'unavailable',
      message: expect.stringMatching(/Could not save settings\.json:.*EISDIR/),
    })
  })

  it('reports live daemon settings warnings for unread, newer-version, and fallback read-only stores', () => {
    expect(
      daemonSettingsStatusField({ unread: false, readOnly: false, cannotSaveReason: null }),
    ).toBeUndefined()
    expect(daemonSettingsStatusField(null)).toBeUndefined()

    const unreadField = daemonSettingsStatusField({
      unread: true,
      readOnly: false,
      cannotSaveReason: 'Could not read settings.json; changes were not saved.',
    })
    expect(unreadField?.settingsWarning).toMatch(/unreadable.*cannot be saved/i)

    const newerField = daemonSettingsStatusField({
      unread: false,
      readOnly: true,
      cannotSaveReason:
        'settings.json comes from a newer version of Kettu; changes were not saved.',
    })
    expect(newerField?.settingsWarning).toMatch(/newer version.*cannot be saved/i)

    const fallbackField = daemonSettingsStatusField({
      unread: false,
      readOnly: false,
      cannotSaveReason: 'settings.json cannot be written; changes were not saved.',
    })
    expect(fallbackField?.settingsWarning).toMatch(/cannot be saved/i)

    const runningText = runningReport(
      {
        version: '0.1.0-test',
        pid: 1234,
        startedAt: Date.now(),
        stopping: false,
        dataPath: '/data',
        service: false,
        key: { storage: 'file', path: '/data/remote/identity.json', private: true },
        hosts: {
          agent: { state: 'ready', pid: 1235, restarts: 0 },
          terminal: { state: 'idle', pid: null, restarts: 0 },
          remote: { state: 'ready', pid: 1236, restarts: 0 },
        },
        connectedDevices: 0,
        direct: null,
        ...unreadField,
      },
      'signed out',
    )
    expect(runningText).toContain('Settings:')
    expect(runningText).toMatch(/unreadable/i)
  })

  it('reports stopped settings.json problems without modifying, deleting, or quarantining the file', async () => {
    const missingDir = await makeTempDir('kettu-settings-status-missing-')
    expect(await stoppedSettingsWarning(missingDir)).toBeNull()

    const okDir = await makeTempDir('kettu-settings-status-ok-')
    await writeFile(path.join(okDir, 'settings.json'), JSON.stringify({ version: 1 }), 'utf8')
    expect(await stoppedSettingsWarning(okDir)).toBeNull()

    const dirCase = await makeTempDir('kettu-settings-status-dir-')
    const settingsDir = path.join(dirCase, 'settings.json')
    const marker = path.join(settingsDir, 'keep.txt')
    await mkdir(settingsDir, { recursive: true, mode: 0o700 })
    await writeFile(marker, 'untouched', 'utf8')
    const dirWarning = await stoppedSettingsWarning(dirCase)
    expect(dirWarning).toMatch(/unreadable.*cannot be saved/i)
    expect(dirWarning).not.toContain(dirCase)
    expect((await lstat(settingsDir)).isDirectory()).toBe(true)
    expect(await readFile(marker, 'utf8')).toBe('untouched')
    const stoppedText = stoppedReport('0.1.0-test', dirCase, 'not signed in', null, dirWarning)
    expect(stoppedText).toContain('Settings:')
    expect(stoppedText).toMatch(/unreadable/i)

    const corruptDir = await makeTempDir('kettu-settings-status-corrupt-')
    const corruptFile = path.join(corruptDir, 'settings.json')
    await writeFile(corruptFile, '{not valid json', 'utf8')
    const corruptWarning = await stoppedSettingsWarning(corruptDir)
    expect(corruptWarning).toMatch(/corrupt.*cannot be saved/i)
    expect(await readFile(corruptFile, 'utf8')).toBe('{not valid json')
    expect((await readdir(corruptDir)).filter((name) => name.includes('.corrupt-'))).toEqual([])

    const invalidDir = await makeTempDir('kettu-settings-status-invalid-')
    await writeFile(
      path.join(invalidDir, 'settings.json'),
      JSON.stringify({ version: 1, proxy: { mode: 'bogus' } }),
      'utf8',
    )
    expect(await stoppedSettingsWarning(invalidDir)).toMatch(/invalid.*cannot be saved/i)

    const newerDir = await makeTempDir('kettu-settings-status-newer-')
    const newerFile = path.join(newerDir, 'settings.json')
    const newerText = JSON.stringify({ version: 999 })
    await writeFile(newerFile, newerText, 'utf8')
    expect(await stoppedSettingsWarning(newerDir)).toMatch(/newer version.*cannot be saved/i)
    expect(await readFile(newerFile, 'utf8')).toBe(newerText)
  })

  it('reloads external edits before daemon writes and rejects newer-version/corrupt files without clobbering (#12310)', async () => {
    const dir = await makeTempDir('kettu-settings-daemon-ext-')
    const filePath = path.join(dir, 'settings.json')
    const store = await SettingsStore.load(dir)
    store.update({ appearance: { textSize: 13 }, remote: { webRemoteAdmin: false } })
    await store.flush()

    // External edit sets webRemoteAdmin=true and textSize=17 while daemon runs.
    const raw = JSON.parse(await readFile(filePath, 'utf8'))
    raw.appearance.textSize = 17
    raw.remote.webRemoteAdmin = true
    await writeFile(filePath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8')

    // Unrelated daemon CLI write preserves both external edits and refreshes in-memory state.
    const until = Date.now() + 60_000
    await saveDaemonSettings(store, () => {
      store.update({ diagnostics: { verboseUntil: until } })
    })
    expect(store.get().appearance.textSize).toBe(17)
    expect(store.get().remote.webRemoteAdmin).toBe(true)
    expect(store.get().diagnostics.verboseUntil).toBe(until)
    const saved = JSON.parse(await readFile(filePath, 'utf8'))
    expect(saved.appearance.textSize).toBe(17)
    expect(saved.remote.webRemoteAdmin).toBe(true)
    expect(saved.diagnostics.verboseUntil).toBe(until)

    // External newer-version edit blocks daemon write without mutating memory or disk.
    const newerText = JSON.stringify({ version: 99999 })
    await writeFile(filePath, newerText, 'utf8')
    let mutated = false
    await expect(
      saveDaemonSettings(store, () => {
        mutated = true
        store.update({ diagnostics: { verboseUntil: null } })
      }),
    ).rejects.toMatchObject({ name: 'ControlError', code: 'unavailable' })
    expect(mutated).toBe(false)
    expect(await readFile(filePath, 'utf8')).toBe(newerText)
    expect(store.get().diagnostics.verboseUntil).toBe(until)
  })
})
