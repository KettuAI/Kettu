import { describe, expect, it } from 'vitest'
import enBots from '@shared/locales/en/bots.json'
import zhBots from '@shared/locales/zh-CN/bots.json'
import { BOT_NAME_CHARS } from './bots'
import { PortRequestError } from './port-rpc'
import {
  describeBotMutationError,
  findBotHandleConflict,
  formatBotMutationError,
  normalizeBotHandle,
  parseBotMutationError,
  sanitizeBotHandleInput,
  validateBotHandle,
  type BotErrorTranslator,
  type BotHandleOwner,
  type BotMutationErrorI18nKey,
} from './bot-handle'

function makeLocaleTranslator(catalog: { errors: typeof enBots.errors }): BotErrorTranslator {
  return (key, params = {}) => {
    const [, leaf] = key.split('.') as ['errors', keyof typeof enBots.errors]
    const template = catalog.errors[leaf]
    return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
      params[name] === undefined ? '' : String(params[name]),
    )
  }
}

describe('bot-handle (#7380)', () => {
  const botsById: Record<string, BotHandleOwner> = {
    'bot-local-1': { id: 'bot-local-1', name: 'Helper', handle: 'bot' },
    'bot-local-2': { id: 'bot-local-2', name: 'Dev Lead', handle: 'dev' },
    'bot-remote-1': { id: 'bot-remote-1', name: 'Remote Ops', handle: 'ops' },
  }
  const homes: Record<string, string | null> = {
    'bot-local-1': null,
    'bot-local-2': null,
    'bot-remote-1': 'host-remote-a',
  }

  it('normalizes and sanitizes Bot handles consistently with leading @ and case folding', () => {
    expect(normalizeBotHandle('  @Bot  ')).toBe('bot')
    expect(normalizeBotHandle('@@@Dev_Lead')).toBe('dev_lead')
    expect(normalizeBotHandle('   ')).toBe('')
    expect(sanitizeBotHandleInput('@My-Bot')).toBe('my-bot')
    expect(sanitizeBotHandleInput('@@@Ops')).toBe('ops')
  })

  it('detects duplicate handles case-insensitively and with leading @ on the same host', () => {
    expect(findBotHandleConflict('bot', botsById, { hostId: null, homes })?.id).toBe('bot-local-1')
    expect(findBotHandleConflict('BOT', botsById, { hostId: null, homes })?.id).toBe('bot-local-1')
    expect(findBotHandleConflict('  @BoT  ', botsById, { hostId: null, homes })?.id).toBe(
      'bot-local-1',
    )
    expect(findBotHandleConflict('@@DEV', botsById, { hostId: null, homes })?.id).toBe(
      'bot-local-2',
    )
    expect(findBotHandleConflict('qa', botsById, { hostId: null, homes })).toBeNull()
  })

  it('scopes handle uniqueness per target home host and excludes self while editing', () => {
    // @ops lives on host-remote-a, so it is free on local computer (null) but taken on host-remote-a.
    expect(findBotHandleConflict('ops', botsById, { hostId: null, homes })).toBeNull()
    expect(findBotHandleConflict('ops', botsById, { hostId: 'host-remote-a', homes })?.id).toBe(
      'bot-remote-1',
    )
    // @bot lives on local computer, so it is free on host-remote-a.
    expect(findBotHandleConflict('bot', botsById, { hostId: 'host-remote-a', homes })).toBeNull()

    // Editing a Bot ignores its own existing handle (even with uppercase or leading @).
    expect(
      validateBotHandle('@BOT', botsById, {
        hostId: null,
        homes,
        excludeBotId: 'bot-local-1',
      }),
    ).toEqual({ status: 'ok', normalized: 'bot', conflict: null })

    // Editing a Bot to another Bot's handle on the same host flags a conflict.
    const taken = validateBotHandle('@DEV', botsById, {
      hostId: null,
      homes,
      excludeBotId: 'bot-local-1',
    })
    expect(taken.status).toBe('taken')
    expect(taken.normalized).toBe('dev')
    expect(taken.conflict?.id).toBe('bot-local-2')
  })

  it('reports invalid syntax before checking conflicts', () => {
    expect(validateBotHandle('', botsById, { hostId: null, homes })).toEqual({
      status: 'invalid',
      normalized: '',
      conflict: null,
    })
    expect(validateBotHandle('-bad', botsById, { hostId: null, homes })).toEqual({
      status: 'invalid',
      normalized: '-bad',
      conflict: null,
    })
    expect(validateBotHandle('中文', botsById, { hostId: null, homes })).toEqual({
      status: 'invalid',
      normalized: '中文',
      conflict: null,
    })
  })

  it('parses structured duplicate-handle errors from PortRequestError and plain Electron PortRejection', () => {
    const portError = new PortRequestError({
      code: 'conflict',
      message: 'A Bot with handle @bot already exists.',
      data: { reason: 'handle_taken', handle: 'bot' },
    })
    expect(parseBotMutationError(portError)).toEqual({ reason: 'handle_taken', handle: 'bot' })

    // Electron contextBridge rejects with plain objects rather than Error instances.
    const plainRejection = {
      name: 'PortRequestError',
      code: 'conflict',
      message: 'A Bot with handle @bot already exists.',
      data: { reason: 'handle_taken', handle: '@BOT' },
    }
    expect(plainRejection instanceof Error).toBe(false)
    expect(parseBotMutationError(plainRejection)).toEqual({
      reason: 'handle_taken',
      handle: 'bot',
    })
  })

  it('falls back to parsing legacy English duplicate-handle conflict messages', () => {
    expect(
      parseBotMutationError({
        code: 'conflict',
        message: 'A Bot with handle @bot already exists.',
      }),
    ).toEqual({ reason: 'handle_taken', handle: 'bot' })

    expect(parseBotMutationError(new Error('Another Bot here already uses @ops_1.'))).toEqual({
      reason: 'handle_taken',
      handle: 'ops_1',
    })

    // Unrelated conflict or generic errors are not misclassified.
    expect(
      parseBotMutationError({
        code: 'conflict',
        message: 'Bot "Helper" is paused.',
      }),
    ).toBeNull()
    expect(
      parseBotMutationError({
        code: 'unavailable',
        message: 'A Bot with handle @bot already exists.',
      }),
    ).toBeNull()
  })

  it('describes all BotChangeFailReason errors with the right field target and params', () => {
    expect(
      describeBotMutationError({
        code: 'conflict',
        message: 'raw',
        data: { reason: 'handle_taken', handle: 'bot' },
      }),
    ).toEqual({
      reason: 'handle_taken',
      field: 'handle',
      i18nKey: 'errors.handleTaken',
      params: { handle: 'bot' },
    })

    expect(
      describeBotMutationError(
        { code: 'conflict', message: 'raw', data: { reason: 'handle_taken' } },
        '@Fallback_1',
      ),
    ).toEqual({
      reason: 'handle_taken',
      field: 'handle',
      i18nKey: 'errors.handleTaken',
      params: { handle: 'fallback_1' },
    })

    expect(
      describeBotMutationError({
        code: 'conflict',
        message: 'raw',
        data: { reason: 'handle_taken' },
      }),
    ).toEqual({
      reason: 'handle_taken',
      field: 'handle',
      i18nKey: 'errors.handleTakenUnnamed',
      params: {},
    })

    expect(
      describeBotMutationError({
        code: 'invalid_params',
        message: 'Invalid Bot handle.',
        data: { reason: 'invalid_handle' },
      }),
    ).toEqual({
      reason: 'invalid_handle',
      field: 'handle',
      i18nKey: 'errors.invalidHandle',
      params: {},
    })

    expect(
      describeBotMutationError({
        code: 'invalid_params',
        message: 'Invalid Bot name.',
        data: { reason: 'invalid_name' },
      }),
    ).toEqual({
      reason: 'invalid_name',
      field: 'name',
      i18nKey: 'errors.invalidName',
      params: { max: BOT_NAME_CHARS },
    })

    expect(
      describeBotMutationError({
        code: 'conflict',
        message: 'ROLE.md conflict',
        data: { reason: 'role_conflict' },
      }),
    ).toEqual({
      reason: 'role_conflict',
      field: null,
      i18nKey: 'errors.roleConflict',
      params: {},
    })
  })

  it('localizes duplicate @handle errors in both en and zh-CN with clear field guidance', () => {
    const duplicateError = {
      name: 'PortRequestError',
      code: 'conflict',
      message: 'A Bot with handle @bot already exists.',
      data: { reason: 'handle_taken', handle: 'bot' },
    }
    const enTranslator = makeLocaleTranslator(enBots)
    const zhTranslator = makeLocaleTranslator(zhBots)

    const enResult = formatBotMutationError(duplicateError, enTranslator, () => 'fallback')
    expect(enResult.descriptor?.field).toBe('handle')
    expect(enResult.message).toContain('@bot')
    expect(enResult.message).toContain('@handle')

    const zhResult = formatBotMutationError(duplicateError, zhTranslator, () => 'fallback')
    expect(zhResult.descriptor?.field).toBe('handle')
    expect(zhResult.message).toContain('@bot')
    expect(zhResult.message).toContain('@代号')
    expect(zhResult.message).not.toContain('already exists')

    const unknownResult = formatBotMutationError(
      new Error('network timeout'),
      zhTranslator,
      (err) => (err instanceof Error ? err.message : String(err)),
    )
    expect(unknownResult).toEqual({ message: 'network timeout', descriptor: null })
  })

  it('keeps en and zh-CN Bot handle hints and error keys 100% aligned', () => {
    expect(enBots.create.handleHint).toMatch(/unique/i)
    expect(zhBots.create.handleHint).toContain('重复')

    const errorKeys: readonly BotMutationErrorI18nKey[] = [
      'errors.handleTaken',
      'errors.handleTakenUnnamed',
      'errors.invalidHandle',
      'errors.invalidName',
      'errors.agentUnusable',
      'errors.unsafeFolder',
      'errors.notFound',
      'errors.roleConflict',
    ]
    for (const key of errorKeys) {
      const [, leaf] = key.split('.') as ['errors', keyof typeof enBots.errors]
      expect(enBots.errors[leaf]).toBeTruthy()
      expect(zhBots.errors[leaf]).toBeTruthy()
    }
  })
})
