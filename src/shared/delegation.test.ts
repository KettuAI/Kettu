import { describe, expect, it } from 'vitest'
import type { DelegateUnavailableReason } from './agent-host'
import {
  canCreateChildSession,
  delegateUnavailableMessageKey,
  resolveDelegatePickerEmptyState,
} from './delegation'
import enComposer from './locales/en/composer.json'
import enHost from './locales/en/host.json'
import zhComposer from './locales/zh-CN/composer.json'
import zhHost from './locales/zh-CN/host.json'

function lookupLocale(catalog: Record<string, unknown>, key: string): unknown {
  return key.split('.').reduce<unknown>((cur, part) => {
    if (cur && typeof cur === 'object' && part in cur) {
      return (cur as Record<string, unknown>)[part]
    }
    return undefined
  }, catalog)
}

describe('canCreateChildSession', () => {
  it('allows active top-level user sessions and blocks child, archived, and non-user sessions', () => {
    expect(canCreateChildSession({ origin: 'user', parentId: null })).toBe(true)
    expect(canCreateChildSession({ origin: 'user', parentId: null, archivedAt: null })).toBe(true)

    expect(canCreateChildSession({ origin: 'user', parentId: 'parent-1' })).toBe(false)
    expect(canCreateChildSession({ origin: 'user', parentId: null, archivedAt: 1700000000 })).toBe(
      false,
    )

    for (const origin of ['subagent', 'task', 'routine', 'bot_main', 'bot_work'] as const) {
      expect(canCreateChildSession({ origin, parentId: null })).toBe(false)
    }
  })
})

describe('resolveDelegatePickerEmptyState', () => {
  const reasons: DelegateUnavailableReason[] = [
    'nested_session',
    'not_user_session',
    'archived',
    'project_archived',
  ]

  it('surfaces an explicit localized reason when canDelegate is false instead of delegation.empty', () => {
    const seen = new Set<string>()
    for (const reason of reasons) {
      const key = delegateUnavailableMessageKey(reason)
      expect(key).not.toBe('delegation.empty')
      expect(key).not.toBe('delegation.noMatch')
      seen.add(key)

      expect(
        resolveDelegatePickerEmptyState({
          loadError: null,
          canDelegate: false,
          unavailableReason: reason,
          query: '',
        }),
      ).toEqual({ kind: 'message', key })

      // Typing a search query must not mask the refusal reason with "No matching agents".
      expect(
        resolveDelegatePickerEmptyState({
          loadError: null,
          canDelegate: false,
          unavailableReason: reason,
          query: 'claude',
        }),
      ).toEqual({ kind: 'message', key })
    }
    expect(seen.size).toBe(reasons.length)
  })

  it('falls back to a generic unavailable key when canDelegate is false without a reason', () => {
    expect(
      resolveDelegatePickerEmptyState({
        loadError: null,
        canDelegate: false,
        unavailableReason: null,
        query: '',
      }),
    ).toEqual({ kind: 'message', key: 'delegation.unavailable.generic' })

    expect(
      resolveDelegatePickerEmptyState({
        loadError: null,
        canDelegate: false,
        unavailableReason: undefined,
        query: 'codex',
      }),
    ).toEqual({ kind: 'message', key: 'delegation.unavailable.generic' })
  })

  it('keeps error precedence and normal empty/search states when delegation is allowed', () => {
    expect(
      resolveDelegatePickerEmptyState({
        loadError: 'Host offline',
        canDelegate: false,
        unavailableReason: 'nested_session',
        query: 'claude',
      }),
    ).toEqual({ kind: 'error', message: 'Host offline' })

    expect(
      resolveDelegatePickerEmptyState({
        loadError: null,
        canDelegate: true,
        unavailableReason: null,
        query: '',
      }),
    ).toEqual({ kind: 'message', key: 'delegation.empty' })

    expect(
      resolveDelegatePickerEmptyState({
        loadError: null,
        canDelegate: true,
        unavailableReason: null,
        query: '  codex  ',
      }),
    ).toEqual({ kind: 'message', key: 'delegation.noMatch' })
  })

  it('defines all delegation unavailable and sub-session nesting messages in both locales', () => {
    const composerKeys = [
      ...reasons.map((reason) => delegateUnavailableMessageKey(reason)),
      delegateUnavailableMessageKey(undefined),
    ]
    for (const key of composerKeys) {
      const en = lookupLocale(enComposer, key)
      const zh = lookupLocale(zhComposer, key)
      expect(typeof en === 'string' && en.trim().length > 0, `missing en composer key ${key}`).toBe(
        true,
      )
      expect(
        typeof zh === 'string' && zh.trim().length > 0,
        `missing zh-CN composer key ${key}`,
      ).toBe(true)
    }

    for (const hostKey of ['session.subSessionNested', 'session.subSessionNotUser']) {
      const en = lookupLocale(enHost, hostKey)
      const zh = lookupLocale(zhHost, hostKey)
      expect(typeof en === 'string' && en.trim().length > 0, `missing en host key ${hostKey}`).toBe(
        true,
      )
      expect(
        typeof zh === 'string' && zh.trim().length > 0,
        `missing zh-CN host key ${hostKey}`,
      ).toBe(true)
    }
  })
})
