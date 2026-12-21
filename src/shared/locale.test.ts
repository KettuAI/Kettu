import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import i18next, { type Resource } from 'i18next'
import { describe, expect, it } from 'vitest'
import { addLocaleFormats, i18nOptions, type Locale } from './locale'
import { scheduleWords } from './schedule'

const LOCALES_DIR = fileURLToPath(new URL('./locales', import.meta.url))
const EN_DIR = join(LOCALES_DIR, 'en')
const ZH_DIR = join(LOCALES_DIR, 'zh-CN')
const CLDR_PLURAL_SUFFIX_RE = /_(zero|one|two|few|many|other)$/
// CLDR Intl.PluralRules('zh-CN') only has the 'other' category; i18next also supports '_zero'.
const UNREACHABLE_ZH_PLURAL_SUFFIX_RE = /_(one|two|few|many)$/

function flattenCatalog(
  node: Record<string, unknown>,
  prefix = '',
  out: Record<string, string> = {},
): Record<string, string> {
  for (const [key, value] of Object.entries(node)) {
    const full = prefix ? `${prefix}.${key}` : key
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      flattenCatalog(value as Record<string, unknown>, full, out)
    } else if (typeof value === 'string') {
      out[full] = value
    }
  }
  return out
}

function loadJson(dir: string, file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, file), 'utf8')) as Record<string, unknown>
}

function createTranslator(locale: Locale, namespaces: readonly string[]) {
  const resources: Resource = { en: {}, 'zh-CN': {} }
  for (const ns of namespaces) {
    resources.en![ns] = loadJson(EN_DIR, `${ns}.json`)
    resources['zh-CN']![ns] = loadJson(ZH_DIR, `${ns}.json`)
  }
  const instance = i18next.createInstance()
  void instance.init(i18nOptions(locale, resources, namespaces[0] ?? 'common'))
  addLocaleFormats(instance)
  return (key: string, params?: Record<string, string | number>): string =>
    (instance.t as (k: string, p?: Record<string, string | number>) => string)(key, params)
}

describe('locale catalogs and zh-CN CLDR plural rules (#8318)', () => {
  const enFiles = readdirSync(EN_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort()
  const zhFiles = readdirSync(ZH_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort()

  it('keeps en and zh-CN namespace files identical and forbids unreachable zh-CN plural suffixes', () => {
    expect(zhFiles).toEqual(enFiles)
    expect(new Intl.PluralRules('zh-CN').resolvedOptions().pluralCategories).toEqual(['other'])

    const unreachableInZh: string[] = []
    const missingInZh: string[] = []
    const extraInZh: string[] = []

    for (const file of enFiles) {
      const en = flattenCatalog(loadJson(EN_DIR, file))
      const zh = flattenCatalog(loadJson(ZH_DIR, file))

      for (const key of Object.keys(zh)) {
        const unreachable = UNREACHABLE_ZH_PLURAL_SUFFIX_RE.exec(key)
        if (unreachable) {
          const base = key.slice(0, -(unreachable[1]!.length + 1))
          const isPlural =
            unreachable[1] === 'one' ||
            `${base}_other` in en ||
            `${base}_one` in en ||
            `${base}_other` in zh
          if (isPlural) unreachableInZh.push(`${file}: ${key}`)
        }
      }

      for (const key of Object.keys(en)) {
        if (key in zh) continue
        const match = CLDR_PLURAL_SUFFIX_RE.exec(key)
        if (match && (match[1] === 'one' || match[1] === 'other')) {
          const base = key.slice(0, -(match[1].length + 1))
          if (`${base}_other` in zh || base in zh) continue
        }
        missingInZh.push(`${file}: ${key}`)
      }

      for (const key of Object.keys(zh)) {
        if (key in en) continue
        const match = CLDR_PLURAL_SUFFIX_RE.exec(key)
        if (match) {
          const base = key.slice(0, -(match[1]!.length + 1))
          if (`${base}_one` in en || `${base}_other` in en) continue
        }
        if (`${key}_one` in en || `${key}_other` in en) continue
        extraInZh.push(`${file}: ${key}`)
      }
    }

    expect(unreachableInZh).toEqual([])
    expect(missingInZh).toEqual([])
    expect(extraInZh).toEqual([])
  })

  it('resolves previously missing bots:delivery.ruleLabel and common:actions.back keys in en and zh-CN', () => {
    const tEn = createTranslator('en', ['common', 'bots'])
    const tZh = createTranslator('zh-CN', ['common', 'bots'])

    expect(tEn('bots:delivery.ruleLabel')).toBe('Rule')
    expect(tZh('bots:delivery.ruleLabel')).toBe('交付规则')

    expect(tEn('common:actions.back')).toBe('Back')
    expect(tZh('common:actions.back')).toBe('返回')

    expect(tEn('common:time.minAgo', { count: 1 })).toBe('1 min ago')
    expect(tZh('common:time.minAgo', { count: 1 })).toBe('1 分钟前')
    expect(tEn('common:time.hAgo', { count: 2 })).toBe('2 h ago')
    expect(tZh('common:time.hAgo', { count: 2 })).toBe('2 小时前')
  })

  it('resolves singular and plural wording cleanly for count=1 and count=2 in en and zh-CN', () => {
    const namespaces = [
      'git',
      'routines',
      'marketplace',
      'session',
      'settings',
      'tasks',
      'updates',
    ] as const
    const tEn = createTranslator('en', namespaces)
    const tZh = createTranslator('zh-CN', namespaces)

    // git: fixChecks title
    expect(tEn('git:next.fixChecks.titleSingle', { name: 'CI' })).toBe('The CI check failed')
    expect(tZh('git:next.fixChecks.titleSingle', { name: 'CI' })).toBe('CI 检查失败了')
    expect(tEn('git:next.fixChecks.title', { count: 1 })).toBe('1 check failed')
    expect(tZh('git:next.fixChecks.title', { count: 1 })).toBe('1 项检查失败了')
    expect(tEn('git:next.fixChecks.title', { count: 2 })).toBe('2 checks failed')
    expect(tZh('git:next.fixChecks.title', { count: 2 })).toBe('2 项检查失败了')

    // routines: scheduleWords hourly singular vs plural
    const from = new Date(2026, 11, 21, 9, 0, 0).getTime()
    const enHourly = scheduleWords(
      { kind: 'every', minutes: 60, from },
      (k, p) => tEn(`routines:${k}`, p),
      'en',
    )
    const zhHourly = scheduleWords(
      { kind: 'every', minutes: 60, from },
      (k, p) => tZh(`routines:${k}`, p),
      'zh-CN',
    )
    const enTwoHours = scheduleWords(
      { kind: 'every', minutes: 120, from },
      (k, p) => tEn(`routines:${k}`, p),
      'en',
    )
    const zhTwoHours = scheduleWords(
      { kind: 'every', minutes: 120, from },
      (k, p) => tZh(`routines:${k}`, p),
      'zh-CN',
    )
    expect(enHourly).toMatch(/^Every hour, counted from /)
    expect(zhHourly).toMatch(/^每小时，从 .+ 起算$/)
    expect(enTwoHours).toMatch(/^Every 2 hours, counted from /)
    expect(zhTwoHours).toMatch(/^每 2 小时，从 .+ 起算$/)

    // Other explicit singular vs plural keys audited across zh-CN
    expect(tEn('marketplace:published.checks.secrets.detailSingle')).toBe(
      'No keys or tokens in its file',
    )
    expect(tZh('marketplace:published.checks.secrets.detailSingle')).toBe('文件里没有密钥和令牌')
    expect(tZh('marketplace:published.checks.secrets.detail', { count: 2 })).toBe(
      '2 个文件里没有密钥和令牌',
    )

    expect(tZh('session:projectMcp.selfRunSingle', { agent: 'Claude', names: 'db' })).toContain(
      '看不到它的调用',
    )
    expect(
      tZh('session:projectMcp.selfRun', { agent: 'Claude', names: 'db, git', count: 2 }),
    ).toContain('看不到它们的调用')

    expect(tZh('settings:hosts.page.uninstall.turnsSingle', { name: 'Mac' })).toBe(
      '这一轮正在 Mac 上运行，会被停掉：',
    )
    expect(tZh('settings:hosts.page.uninstall.turns', { name: 'Mac', count: 2 })).toBe(
      '这些轮次正在 Mac 上运行，会被停掉：',
    )

    expect(tZh('tasks:review.commentsSingle', { agent: 'Claude' })).toBe(
      '退回时，你在文档上的评论会一起交回给 Claude',
    )
    expect(tZh('tasks:review.comments', { agent: 'Claude', count: 2 })).toBe(
      '退回时，你在文档上的 2 条评论会一起交回给 Claude',
    )

    expect(tZh('updates:harness.waitingNoteSingle')).toBe('等它正在运行的会话结束')
    expect(tZh('updates:harness.waitingNote', { count: 2 })).toBe('等它正在运行的 2 个会话结束')

    expect(tZh('updates:harness.nowTitleSingle', { name: 'Codex' })).toBe(
      '停止 Codex 正在运行的会话？',
    )
    expect(tZh('updates:harness.nowTitle', { name: 'Codex', count: 2 })).toBe(
      '停止 Codex 正在运行的 2 个会话？',
    )
    expect(tZh('updates:harness.nowTitleHostSingle', { name: 'Codex', host: 'Mini' })).toBe(
      '停止 Mini 上 Codex 正在运行的会话？',
    )
    expect(tZh('updates:harness.nowTitleHost', { name: 'Codex', host: 'Mini', count: 2 })).toBe(
      '停止 Mini 上 Codex 正在运行的 2 个会话？',
    )
  })

  it('resolves split projected-at-reset and categorized quota failure keys in en and zh-CN (#8381, #8382)', () => {
    const tEn = createTranslator('en', ['usage'])
    const tZh = createTranslator('zh-CN', ['usage'])

    expect(tEn('usage:quota.tip.projectedUsedAtReset', { percent: 90 })).toBe('~90% used at reset')
    expect(tEn('usage:quota.tip.projectedLeftAtReset', { percent: 10 })).toBe('~10% left at reset')
    expect(tZh('usage:quota.tip.projectedUsedAtReset', { percent: 90 })).toBe('重置时约用掉 90%')
    expect(tZh('usage:quota.tip.projectedLeftAtReset', { percent: 10 })).toBe('重置时约剩 10%')

    expect(
      tEn('usage:quota.failure.networkHost', { host: 'daily-cloudcode-pa.googleapis.com' }),
    ).toBe('Network or proxy error reaching daily-cloudcode-pa.googleapis.com')
    expect(
      tZh('usage:quota.failure.networkHost', { host: 'daily-cloudcode-pa.googleapis.com' }),
    ).toBe('网络或代理异常，无法连接 daily-cloudcode-pa.googleapis.com')
    expect(tEn('usage:quota.failure.verifyAccount')).toBe('Account verification required')
    expect(tZh('usage:quota.failure.verifyAccount')).toBe('需要验证账号')
    expect(tEn('usage:quota.failure.auth')).toBe('Sign-in expired; sign in again')
    expect(tZh('usage:quota.failure.auth')).toBe('登录已失效，请重新登录')
  })

  it('resolves manual session settle keys cleanly in en and zh-CN (#3439)', () => {
    const tEn = createTranslator('en', ['sidebar', 'host'])
    const tZh = createTranslator('zh-CN', ['sidebar', 'host'])

    expect(tEn('sidebar:row.settle')).toBe('Settle')
    expect(tZh('sidebar:row.settle')).toBe('收尾')
    expect(tEn('sidebar:row.unsettle')).toBe('Unsettle')
    expect(tZh('sidebar:row.unsettle')).toBe('取消收尾')
    expect(tEn('sidebar:row.settled', { title: 'Refactor' })).toBe('Settled “Refactor”')
    expect(tZh('sidebar:row.settled', { title: '重构' })).toBe('已收尾「重构」')
    expect(tEn('sidebar:list.settled', { count: 3 })).toBe('Settled 3')
    expect(tZh('sidebar:list.settled', { count: 3 })).toBe('已收尾 3')
    expect(tEn('sidebar:search.settledTag')).toBe('Settled')
    expect(tZh('sidebar:search.settledTag')).toBe('已收尾')
    expect(tEn('sidebar:card.settled')).toBe('Settled')
    expect(tZh('sidebar:card.settled')).toBe('已收尾')
    expect(tEn('host:session.cannotSettleWaiting')).toBe(
      'Answer the pending approval before settling this session',
    )
    expect(tZh('host:session.cannotSettleWaiting')).toBe('请先处理待审批请求，再收尾这个会话')
  })
})
