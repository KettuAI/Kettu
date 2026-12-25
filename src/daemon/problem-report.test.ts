import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import { daemonPart, daemonReport, inspectReportSettings, logsOnlyReport } from './problem-report'

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-problem-report-'))
  dirs.push(dir)
  return dir
}

describe('inspectReportSettings and offline problem reports', () => {
  it('returns no warning or status for valid or missing settings.json', async () => {
    const emptyDir = await makeTempDir()
    const missing = await inspectReportSettings(emptyDir)
    expect(missing.status).toBeNull()
    expect(missing.warning).toBeNull()
    expect(missing.settings.unread).toBeUndefined()

    const validDir = await makeTempDir()
    await writeFile(
      path.join(validDir, 'settings.json'),
      JSON.stringify({ version: 1, appearance: { theme: 'dark' } }),
      'utf8',
    )
    const valid = await inspectReportSettings(validDir)
    expect(valid.status).toBeNull()
    expect(valid.warning).toBeNull()
    expect(valid.settings.appearance.theme).toBe('dark')
  })

  it('warns and marks defaults in report.json and settings.json without leaking corrupt contents or secrets', async () => {
    const secret = 'sk-ant-api03-SECRETTOKEN1234567890ABCD'
    const cases: Array<{ label: string; content: string; expectedStatus: 'corrupt' | 'invalid' }> =
      [
        { label: 'malformed JSON', content: `{not json "${secret}"`, expectedStatus: 'corrupt' },
        { label: 'empty file', content: '', expectedStatus: 'corrupt' },
        { label: 'JSON array', content: `["${secret}"]`, expectedStatus: 'invalid' },
        { label: 'JSON null', content: 'null', expectedStatus: 'invalid' },
      ]

    for (const testCase of cases) {
      const dataPath = await makeTempDir()
      const settingsPath = path.join(dataPath, 'settings.json')
      await writeFile(settingsPath, testCase.content, 'utf8')

      const inspected = await inspectReportSettings(dataPath)
      expect(inspected.warning, testCase.label).toBeTruthy()
      expect(inspected.warning, testCase.label).not.toContain(secret)
      expect(inspected.warning, testCase.label).not.toContain(dataPath)
      expect(inspected.status, testCase.label).toMatchObject({
        status: testCase.expectedStatus,
        usingDefaults: true,
      })
      expect(inspected.settings.unread, testCase.label).toBe(true)

      const outDir = await makeTempDir()
      const built = await logsOnlyReport(
        {
          description: 'test offline report',
          range: { kind: 'hour' },
          extras: [],
          context: null,
        },
        daemonPart('0.1.109', null, inspected.status),
        inspected.settings,
        null,
        outDir,
      )
      expect(built.ok, testCase.label).toBe(true)
      if (!built.ok) continue

      const zip = await JSZip.loadAsync(await readFile(built.file))
      const reportText = await zip.file('report.json')!.async('string')
      const settingsText = await zip.file('settings.json')!.async('string')
      const reportJson = JSON.parse(reportText)
      const settingsJson = JSON.parse(settingsText)

      expect(reportJson.settingsStatus, testCase.label).toMatchObject({
        status: testCase.expectedStatus,
        usingDefaults: true,
      })
      expect(settingsJson.unread, testCase.label).toBe(true)

      // Never embed the raw corrupt file, secrets, or local path into the archive.
      for (const [name, entry] of Object.entries(zip.files)) {
        const body = await entry.async('string')
        expect(body, `${testCase.label}:${name}`).not.toContain(secret)
        expect(body, `${testCase.label}:${name}`).not.toContain('{not json')
        expect(body, `${testCase.label}:${name}`).not.toContain(dataPath)
      }
      // The original file on disk stays untouched.
      expect(await readFile(settingsPath, 'utf8')).toBe(testCase.content)
    }
  })

  it('marks partial field defaults when settings.json has invalid fields', async () => {
    const dataPath = await makeTempDir()
    await writeFile(
      path.join(dataPath, 'settings.json'),
      JSON.stringify({ version: 1, appearance: { theme: 'dark' }, proxy: { mode: 'bogus' } }),
      'utf8',
    )
    const inspected = await inspectReportSettings(dataPath)
    expect(inspected.warning).toContain('invalid entries')
    expect(inspected.status).toMatchObject({
      status: 'invalid',
      usingDefaults: false,
      partialDefaults: true,
    })
    expect(inspected.settings.appearance.theme).toBe('dark')
    expect(inspected.settings.unread).toBeUndefined()
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'warns and marks unreadable settings.json without leaking its path',
    async () => {
      const dataPath = await makeTempDir()
      const settingsPath = path.join(dataPath, 'settings.json')
      await writeFile(settingsPath, JSON.stringify({ version: 1 }), { mode: 0o000 })
      try {
        const inspected = await inspectReportSettings(dataPath)
        expect(inspected.warning).toContain('could not be read')
        expect(inspected.warning).not.toContain(dataPath)
        expect(inspected.status).toMatchObject({
          status: 'unreadable',
          usingDefaults: true,
        })
        expect(inspected.settings.unread).toBe(true)
      } finally {
        await chmod(settingsPath, 0o600)
      }
    },
  )
})

describe('daemonReport settings fallback marker', () => {
  it('marks report.json when the daemon runs on unread fallback settings', async () => {
    const dataPath = await makeTempDir()
    const settings: SettingsFile = { ...structuredClone(DEFAULT_SETTINGS), unread: true }
    const built = await daemonReport(
      {
        status: () => ({
          agent: { state: 'stopped', pid: null, restarts: 0 },
          terminal: { state: 'stopped', pid: null, restarts: 0 },
          remote: { state: 'stopped', pid: null, restarts: 0 },
        }),
        agentReady: () => false,
        report: async () => {
          throw new Error('unexpected')
        },
      },
      { version: '0.1.109', dataPath, settings },
      {
        description: 'test report',
        range: { kind: 'hour' },
        extras: [],
        context: null,
      },
    )
    expect(built.ok).toBe(true)
    if (!built.ok) return
    const zip = await JSZip.loadAsync(await readFile(built.file))
    const reportJson = JSON.parse(await zip.file('report.json')!.async('string'))
    const settingsJson = JSON.parse(await zip.file('settings.json')!.async('string'))
    expect(reportJson.settingsStatus).toMatchObject({
      status: 'unreadable',
      usingDefaults: true,
    })
    expect(settingsJson.unread).toBe(true)
  })
})
