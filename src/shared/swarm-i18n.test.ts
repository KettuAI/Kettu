import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

type JsonRecord = Record<string, unknown>

function readLocaleJson(locale: 'en' | 'zh-CN', ns: string): JsonRecord {
  const filePath = resolve(process.cwd(), 'src/shared/locales', locale, `${ns}.json`)
  return JSON.parse(readFileSync(filePath, 'utf8')) as JsonRecord
}

function getByPath(obj: JsonRecord, path: string): unknown {
  let cursor: unknown = obj
  for (const part of path.split('.')) {
    if (typeof cursor !== 'object' || cursor === null || !(part in cursor)) return undefined
    cursor = (cursor as JsonRecord)[part]
  }
  return cursor
}

function flattenLeafStrings(node: unknown, prefix = ''): Map<string, string> {
  const out = new Map<string, string>()
  if (typeof node === 'string') {
    out.set(prefix, node)
    return out
  }
  if (typeof node === 'object' && node !== null && !Array.isArray(node)) {
    for (const [key, value] of Object.entries(node as JsonRecord)) {
      const next = prefix ? `${prefix}.${key}` : key
      for (const [k, v] of flattenLeafStrings(value, next)) out.set(k, v)
    }
  }
  return out
}

function placeholdersOf(text: string): string[] {
  const set = new Set<string>()
  for (const match of text.matchAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g)) {
    set.add(match[1]!)
  }
  return [...set].sort()
}

describe('Swarm 中英双语 i18n 键一致性', () => {
  it('session.json 下 swarm 与 agyTool 新增 Swarm 键在 en 与 zh-CN 中完全对称且占位符一致', () => {
    const en = readLocaleJson('en', 'session')
    const zh = readLocaleJson('zh-CN', 'session')

    const subtrees = ['swarm', 'agyTool.swarm']
    for (const path of subtrees) {
      const enLeaves = flattenLeafStrings(getByPath(en, path), path)
      const zhLeaves = flattenLeafStrings(getByPath(zh, path), path)
      expect(enLeaves.size).toBeGreaterThan(0)
      expect([...zhLeaves.keys()].sort()).toEqual([...enLeaves.keys()].sort())
      for (const [key, enVal] of enLeaves) {
        const zhVal = zhLeaves.get(key)
        expect(enVal.trim().length, `en:${key}`).toBeGreaterThan(0)
        expect(zhVal?.trim().length ?? 0, `zh-CN:${key}`).toBeGreaterThan(0)
        expect(placeholdersOf(zhVal!), `placeholders:${key}`).toEqual(placeholdersOf(enVal))
      }
    }

    for (const key of ['agyTool.post_message', 'agyTool.read_board', 'agyTool.swarm_wait']) {
      const enVal = getByPath(en, key)
      const zhVal = getByPath(zh, key)
      expect(typeof enVal).toBe('string')
      expect(typeof zhVal).toBe('string')
      expect((enVal as string).trim().length).toBeGreaterThan(0)
      expect((zhVal as string).trim().length).toBeGreaterThan(0)
    }
  })

  it('shell.json、composer.json 与 sidebar.json 的新增 Swarm 键双语齐全且占位符一致', () => {
    const checks: Array<{ ns: string; keys: string[] }> = [
      {
        ns: 'shell',
        keys: [
          'headerTools.swarm',
          'shortcuts.toggleSwarm',
          'surfaces.list.swarm',
          'surfaces.swarmLive',
        ],
      },
      {
        ns: 'composer',
        keys: [
          'slash.multiAgentGroup',
          'slash.swarmPreviewBadge',
          'slash.swarmBoardDesc',
          'slash.swarmBoardBadge',
          'slash.swarmBoardOpened',
          'slash.swarmBoardEmpty',
        ],
      },
      {
        ns: 'sidebar',
        keys: ['row.swarmLabel', 'row.swarmActive', 'row.swarmUntitled', 'row.swarmTooltip'],
      },
    ]

    for (const { ns, keys } of checks) {
      const en = readLocaleJson('en', ns)
      const zh = readLocaleJson('zh-CN', ns)
      for (const key of keys) {
        const enVal = getByPath(en, key)
        const zhVal = getByPath(zh, key)
        expect(typeof enVal, `en:${ns}.${key}`).toBe('string')
        expect(typeof zhVal, `zh-CN:${ns}.${key}`).toBe('string')
        expect((enVal as string).trim().length, `en:${ns}.${key}`).toBeGreaterThan(0)
        expect((zhVal as string).trim().length, `zh-CN:${ns}.${key}`).toBeGreaterThan(0)
        expect(placeholdersOf(zhVal as string), `placeholders:${ns}.${key}`).toEqual(
          placeholdersOf(enVal as string),
        )
      }
    }
  })
})
