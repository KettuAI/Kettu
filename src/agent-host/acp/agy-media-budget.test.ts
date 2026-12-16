// Unit tests for Google Antigravity inline media budget detection and localized guidance.

import type { Locale } from '@shared/locale'
import { describe, expect, it } from 'vitest'
import { currentLocale, setLocale } from '../i18n'
import {
  AGY_MEDIA_BUDGET_DEGRADE_VERSION,
  agyInlineMediaBudgetErrorText,
  agyVersionDegradesInlineMedia,
  formatAgyInlineMediaBudgetError,
  formatAgyMediaLimit,
  isAgyInlineMediaBudgetError,
  rewriteAgyMediaBudgetNotice,
} from './agy-media-budget'

const RAW_GENERATE_ERROR =
  'agent executor error: generating and executing: resolving message[101] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824'

const RAW_COMPACT_ERROR =
  'agent executor error: pre-invocation hook: context summarization: resolving message[101] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824'

function withLocale<T>(locale: Locale, run: () => T): T {
  const previous = currentLocale() === 'zh-CN' ? 'zh-CN' : 'en'
  setLocale(locale)
  try {
    return run()
  } finally {
    setLocale(previous)
  }
}

describe('agy inline media budget detection and formatting', () => {
  it('matches upstream mediaresolve and request media budget error variants', () => {
    expect(isAgyInlineMediaBudgetError(RAW_GENERATE_ERROR)).toBe(true)
    expect(isAgyInlineMediaBudgetError(RAW_COMPACT_ERROR)).toBe(true)
    expect(isAgyInlineMediaBudgetError('mediaresolve: request inline media budget exceeded')).toBe(
      true,
    )
    expect(isAgyInlineMediaBudgetError('Request inline media budget exceeded')).toBe(true)
    expect(isAgyInlineMediaBudgetError('request media exceeds limit 33554432')).toBe(true)

    expect(isAgyInlineMediaBudgetError('')).toBe(false)
    expect(isAgyInlineMediaBudgetError('RESOURCE_EXHAUSTED (code 429): quota reached')).toBe(false)
    expect(
      isAgyInlineMediaBudgetError(
        'The input token count exceeds the maximum number of tokens allowed.',
      ),
    ).toBe(false)
  })

  it('formats reported byte limits cleanly and falls back to 24 MiB', () => {
    expect(formatAgyMediaLimit(RAW_GENERATE_ERROR)).toBe('24 MiB')
    expect(formatAgyMediaLimit('request media exceeds limit 33554432')).toBe('32 MiB')
    expect(formatAgyMediaLimit('request media exceeds limit 25690112')).toBe('24.5 MiB')
    expect(formatAgyMediaLimit('request media exceeds limit 25000000')).toBe('23.8 MiB')
    expect(formatAgyMediaLimit('request inline media budget exceeded')).toBe('24 MiB')
    expect(formatAgyMediaLimit('request media exceeds limit 0')).toBe('24 MiB')
  })

  it('compares agy versions against 1.5.32', () => {
    expect(AGY_MEDIA_BUDGET_DEGRADE_VERSION).toBe('1.5.32')
    expect(agyVersionDegradesInlineMedia('1.5.31')).toBe(false)
    expect(agyVersionDegradesInlineMedia('v1.5.31')).toBe(false)
    expect(agyVersionDegradesInlineMedia('1.5.32-rc.1')).toBe(false)
    expect(agyVersionDegradesInlineMedia(null)).toBe(false)
    expect(agyVersionDegradesInlineMedia(undefined)).toBe(false)
    expect(agyVersionDegradesInlineMedia('')).toBe(false)
    expect(agyVersionDegradesInlineMedia('dev')).toBe(false)

    expect(agyVersionDegradesInlineMedia('1.5.32')).toBe(true)
    expect(agyVersionDegradesInlineMedia('v1.5.32')).toBe(true)
    expect(agyVersionDegradesInlineMedia('1.5.33')).toBe(true)
    expect(agyVersionDegradesInlineMedia('1.6.0')).toBe(true)
  })

  it('formats English guidance for < 1.5.32, >= 1.5.32, and unknown versions', () => {
    withLocale('en', () => {
      const oldVersion = formatAgyInlineMediaBudgetError({
        agent: 'Google Antigravity',
        version: 'v1.5.31',
        rawMessage: RAW_GENERATE_ERROR,
      })
      expect(oldVersion).toContain('Google Antigravity')
      expect(oldVersion).toContain('24 MiB')
      expect(oldVersion).toContain('(agy 1.5.31)')
      expect(oldVersion).toContain('/compact')
      expect(oldVersion).toContain('1.5.32')
      expect(oldVersion).toContain('Settings › Harnesses')
      expect(oldVersion).toContain('`agy update`')

      const unknownVersion = formatAgyInlineMediaBudgetError({
        version: null,
        rawMessage: 'request media exceeds limit 33554432',
      })
      expect(unknownVersion).toContain('Google Antigravity')
      expect(unknownVersion).toContain('32 MiB')
      expect(unknownVersion).toContain('before 1.5.32')
      expect(unknownVersion).toContain('Settings › Harnesses')
      expect(unknownVersion).toContain('`agy update`')

      const upgraded = formatAgyInlineMediaBudgetError({
        agent: 'Antigravity (Work)',
        version: '1.5.32',
        rawMessage: RAW_GENERATE_ERROR,
      })
      expect(upgraded).toContain('Antigravity (Work)')
      expect(upgraded).toContain('24 MiB')
      expect(upgraded).toContain('per-request inline media limit')
      expect(upgraded).toContain('single turn')
      expect(upgraded).not.toContain('agy update')
    })
  })

  it('formats zh-CN guidance for < 1.5.32, >= 1.5.32, and unknown versions', () => {
    withLocale('zh-CN', () => {
      const oldVersion = formatAgyInlineMediaBudgetError({
        agent: 'Google Antigravity',
        version: '1.5.31',
        rawMessage: RAW_COMPACT_ERROR,
      })
      expect(oldVersion).toContain('Google Antigravity')
      expect(oldVersion).toContain('24 MiB')
      expect(oldVersion).toContain('内联媒体上限（agy 1.5.31）')
      expect(oldVersion).toContain('/compact')
      expect(oldVersion).toContain('设置 › Harness')
      expect(oldVersion).toContain('1.5.32')
      expect(oldVersion).toContain('`agy update`')

      const unknownVersion = formatAgyInlineMediaBudgetError({
        version: 'unknown',
        rawMessage: RAW_GENERATE_ERROR,
      })
      expect(unknownVersion).toContain('内联媒体上限')
      expect(unknownVersion).toContain('低于 1.5.32')
      expect(unknownVersion).toContain('设置 › Harness')

      const upgraded = formatAgyInlineMediaBudgetError({
        version: '1.5.32',
        rawMessage: RAW_GENERATE_ERROR,
      })
      expect(upgraded).toContain('单次请求的 24 MiB 内联媒体上限')
      expect(upgraded).toContain('减少单轮发送的媒体数量或文件体积')
      expect(upgraded).not.toContain('agy update')
    })
  })

  it('extracts media budget errors from JSON-RPC message and data payloads', () => {
    withLocale('en', () => {
      const fromDetails = agyInlineMediaBudgetErrorText(
        { message: 'Internal error', data: { details: RAW_GENERATE_ERROR } },
        { agent: 'Google Antigravity', version: '1.5.31' },
      )
      expect(fromDetails).toContain('(agy 1.5.31)')
      expect(fromDetails).toContain('24 MiB')

      const fromNested = agyInlineMediaBudgetErrorText(
        { message: 'Internal error', data: { detail: RAW_COMPACT_ERROR } },
        { agent: 'Google Antigravity', version: '1.5.32' },
      )
      expect(fromNested).toContain('single turn')
      expect(fromNested).not.toContain('agy update')

      const fromMessage = agyInlineMediaBudgetErrorText(
        { message: RAW_GENERATE_ERROR },
        { version: null },
      )
      expect(fromMessage).toContain('before 1.5.32')

      expect(
        agyInlineMediaBudgetErrorText(
          { message: 'Internal error', data: { details: 'socket hang up' } },
          { version: '1.5.31' },
        ),
      ).toBeNull()
    })
  })

  it('rewrites raw error notices cleanly without leaking raw mediaresolve text', () => {
    withLocale('en', () => {
      const titleOnly = rewriteAgyMediaBudgetNotice(
        { title: RAW_GENERATE_ERROR },
        { agent: 'Google Antigravity', version: '1.5.31' },
      )
      expect(titleOnly).not.toBeNull()
      expect(titleOnly?.title).toContain('(agy 1.5.31)')
      expect(titleOnly?.description).toBeUndefined()
      expect(titleOnly?.message).toBe(titleOnly?.title)

      const withCleanTitle = rewriteAgyMediaBudgetNotice(
        { title: 'Request failed', description: RAW_COMPACT_ERROR },
        { agent: 'Google Antigravity', version: '1.5.32' },
      )
      expect(withCleanTitle?.title).toBe('Request failed')
      expect(withCleanTitle?.description).toContain('single turn')
      expect(withCleanTitle?.message).toBe(withCleanTitle?.description)

      const rawTitleAndDescription = rewriteAgyMediaBudgetNotice(
        {
          title: 'mediaresolve: request inline media budget exceeded',
          description: 'request media exceeds limit 33554432',
        },
        { agent: 'Google Antigravity', version: '1.5.31' },
      )
      expect(rawTitleAndDescription?.title).toContain('32 MiB')
      expect(rawTitleAndDescription?.title).toContain('(agy 1.5.31)')
      expect(rawTitleAndDescription?.description).toBeUndefined()

      expect(
        rewriteAgyMediaBudgetNotice({ title: 'Context window exceeded', description: 'too long' }),
      ).toBeNull()
    })
  })
})
