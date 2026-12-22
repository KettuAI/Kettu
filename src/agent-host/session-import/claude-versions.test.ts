import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import type { DiscoveredImportSession, DiscoverImportableParams } from '@shared/session-import'
import { SessionImportDiscoveryService } from './discovery-service'

let root: string
let folder: string
let imported: Set<string>

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-claude-versions-')))
  folder = path.join(root, '.claude', 'projects', 'slug')
  imported = new Set()
  await mkdir(folder, { recursive: true })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const START = Date.parse('2026-10-05T10:00:00.000Z')

/** A message sent `minute` minutes in; like Claude Code's, a copy keeps its id and time. */
function message(uuid: string, minute: number, text = `Text of ${uuid}`): Record<string, unknown> {
  return {
    parentUuid: null,
    type: 'user',
    message: { role: 'user', content: text },
    uuid,
    timestamp: new Date(START + minute * 60_000).toISOString(),
    cwd: root,
  }
}

function compaction(uuid: string, minute: number, before: string): Record<string, unknown> {
  return {
    ...message(uuid, minute),
    logicalParentUuid: before,
    type: 'system',
    subtype: 'compact_boundary',
    message: undefined,
  }
}

function lines(sessionId: string, records: Record<string, unknown>[]): string {
  return records.map((record) => `${JSON.stringify({ ...record, sessionId })}\n`).join('')
}

const seed = (id: string, records: Record<string, unknown>[]): Promise<void> =>
  writeFile(path.join(folder, `${id}.jsonl`), lines(id, records), 'utf8')

function newService(): SessionImportDiscoveryService {
  return new SessionImportDiscoveryService({
    platform: process.platform as Platform,
    home: root,
    env: async () => ({}),
    settings: () => ({ agents: {}, addedAgents: [] }),
    listAgents: () => [],
    runningRuntime: () => null,
    isProjectRegistered: () => false,
    findImported: ({ nativeSessionId }) =>
      imported.has(nativeSessionId) ? { sessionId: 'kettu-1', projectPath: root } : null,
  })
}

async function discover(params: DiscoverImportableParams = {}): Promise<DiscoveredImportSession[]> {
  const result = await newService().discover({ harnessIds: ['claude-code'], ...params })
  return result.sessions
}

const versions = (sessions: DiscoveredImportSession[]): unknown[] =>
  sessions.map((s) => [s.acpSessionId, s.versionGroup !== undefined, s.earlierVersion === true])

describe('versions of one Claude Code conversation (#8983)', () => {
  it('groups files that share messages and marks all but the newest', async () => {
    await seed('first', [message('a', 0), message('b', 1)])
    await seed('retry', [message('a', 0), message('c', 5)])
    await seed('latest', [message('a', 0), message('c', 5), message('d', 9)])
    await seed('other', [message('x', 3, 'Text of a')])

    const all = await discover()
    expect(versions(all)).toEqual([
      ['latest', true, false],
      ['retry', true, true],
      ['other', false, false],
      ['first', true, true],
    ])
    expect(new Set(all.flatMap((s) => s.versionGroup ?? [])).size).toBe(1)

    // What a page, a search or an import leaves out still counts.
    expect(versions(await discover({ limit: 1, cursor: '1' }))).toEqual([['retry', true, true]])
    expect(versions(await discover({ query: 'claude --resume first' }))).toEqual([
      ['first', true, true],
    ])
    imported.add('latest')
    expect(versions(await discover({ hideImported: true }))).toEqual([
      ['retry', true, true],
      ['other', false, false],
      ['first', true, true],
    ])
  })

  it('finds the file a copy made after a compaction came from', async () => {
    const filler = 'x'.repeat(4_000)
    const long = Array.from({ length: 1_000 }, (_, i) => message(`m${i}`, i, filler))
    const compacted = compaction('compact', 400.5, 'm400')
    await seed('original', [...long.slice(0, 401), compacted, ...long.slice(401)])
    await seed('copy', [compacted, message('s', 401), message('y', 1_100)])
    // Overlaps the compaction in time, but shares nothing.
    await seed(
      'unrelated',
      long.map((record, i) => ({ ...record, uuid: `u${i}` })),
    )
    // Compacted right after a resume, so only the new file has the compaction's line.
    await seed('resumed', [compaction('compact-2', 2_000, 'm999'), message('z', 2_001)])

    const grouped = [
      ['resumed', true, false],
      ['copy', true, true],
      ['original', true, true],
      ['unrelated', false, false],
    ]
    expect(versions(await discover())).toEqual(grouped)

    // A file that grew is read again, one that did not is not.
    await appendFile(path.join(folder, 'original.jsonl'), lines('original', [message('n', 1_050)]))
    expect(versions(await discover())).toEqual(grouped)
  })

  it('groups files whose first message is longer than the listing reads', async () => {
    const image = message('image', 0, 'x'.repeat(200_000))
    await seed('first', [image, message('b', 1)])
    await seed('latest', [image, message('c', 5)])

    expect(versions(await discover())).toEqual([
      ['latest', true, false],
      ['first', true, true],
    ])
  })
})
