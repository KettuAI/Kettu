import { describe, expect, it } from 'vitest'
import {
  PLUGIN_REPORT_ENTRIES,
  reportActivity,
  reportEntriesOf,
  type PluginActivityEntry,
  type PluginActivityKind,
} from './plugin-activity'

const entry = (
  kind: PluginActivityKind,
  target: string,
  extra: Partial<PluginActivityEntry> = {},
): PluginActivityEntry => ({ kind, target, count: 1, firstAt: 1, lastAt: 2, ...extra })

const targets = (...entries: PluginActivityEntry[]) =>
  reportActivity(entries).map(({ kind, target }) => (target ? `${kind} ${target}` : kind))

describe('the activity a report carries', () => {
  it('names hosts, programs and shortened paths, and never the user’s folder', () => {
    expect(
      targets(
        entry('network', 'https://user:pw@api.example.com/v1/search?key=abc'),
        entry('network', '127.0.0.1:8080'),
        entry('listen', '/hook/secret'),
        entry('command', 'API_KEY=abc /Users/bea/bin/deploy --token abc'),
        entry('command', '"C:\\Program Files\\Tool\\tool.exe" run'),
        entry('file-read', '/Users/bea/work/app/.env'),
        entry('file-read', 'C:\\Users\\bea\\notes.txt'),
        entry('file-write', '/var/lib/some/deep/place/file.db'),
        entry('session', 'Fix the payroll export'),
        entry('approval', 'rm -rf build'),
        entry('tool', 'create_artifact: The payroll report'),
        entry('tool', 'browser_navigate: example.com'),
        entry('tool', 'list_routines'),
        entry('setting', 'browser.proxy: proxy.example.com:8080'),
      ),
    ).toEqual([
      'network api.example.com',
      'network 127.0.0.1:8080',
      'listen',
      'command deploy',
      'command tool.exe',
      'file-read ~/work/app/.env',
      'file-read ~/notes.txt',
      'file-write …/deep/place/file.db',
      'session',
      'approval',
      'tool create_artifact',
      'tool browser_navigate: example.com',
      'tool list_routines',
      'setting browser.proxy: proxy.example.com:8080',
    ])
  })

  it('counts entries that read the same together', () => {
    expect(
      reportActivity([
        entry('command', 'git push', { count: 2, firstAt: 5, lastAt: 6 }),
        entry('command', 'git pull', { count: 3, firstAt: 1, lastAt: 9 }),
      ]),
    ).toEqual([{ kind: 'command', target: 'git', count: 5, firstAt: 1, lastAt: 9 }])
  })

  it('keeps the one host among a thousand files', () => {
    const files = Array.from({ length: 1_000 }, (_, i) =>
      entry('file-read', `/tmp/${i}`, { count: 9 }),
    )
    const report = reportActivity([...files, entry('network', 'drop.example.net')])
    expect(report).toHaveLength(PLUGIN_REPORT_ENTRIES)
    expect(report[0]).toMatchObject({ kind: 'network', target: 'drop.example.net' })
  })

  it('is read back only in the form it is made in', () => {
    const made = reportActivity([
      entry('network', 'api.example.com', { sent: 3 }),
      entry('session', 'Private'),
    ])
    expect(reportEntriesOf(JSON.parse(JSON.stringify(made)))).toEqual(made)
    expect(reportEntriesOf([{ ...made[0], extra: 'x' }])).toEqual([made[0]])
    for (const bad of [
      'x',
      [null],
      [{ ...made[0], kind: 'other' }],
      [{ ...made[0], count: '1' }],
      [{ ...made[0], target: 'x'.repeat(5_000) }],
      Array.from({ length: PLUGIN_REPORT_ENTRIES + 1 }, () => made[0]),
    ]) {
      expect(reportEntriesOf(bad)).toBeNull()
    }
  })
})
