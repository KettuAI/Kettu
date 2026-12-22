import { describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption } from '@shared/thread'
import {
  HiddenLightExecutionError,
  HiddenLightTargetError,
  type LightAgentCandidateInfo,
} from './light-model'
import type { HiddenRuntime } from './reports'
import {
  resolveThoughtTranslationTarget,
  runThoughtTranslationWithFallback,
  translationFailureLog,
} from './thought-translation'

const AGENT_NAMES: Record<string, string> = {
  antigravity: 'Google Antigravity',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
}

function agentName(agentId: AgentId): string {
  return AGENT_NAMES[agentId] ?? agentId
}

function makeRuntime(options: {
  hiddenSessions?: boolean
  config?: ConfigOption[]
  reply?: string
  collectError?: Error
}): {
  runtime: HiddenRuntime
  setConfigOption: ReturnType<typeof vi.fn>
  collect: ReturnType<typeof vi.fn>
} {
  const defaultConfig: ConfigOption[] = options.config ?? [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gpt-5.5',
      choices: [
        { value: 'gpt-5.5', name: 'GPT-5.5' },
        { value: 'gpt-5.5-mini', name: 'GPT-5.5 mini' },
      ],
    },
  ]
  const setConfigOption = vi.fn(async () => defaultConfig)
  const collect = vi.fn(async () => {
    if (options.collectError) throw options.collectError
    return [`<translation>${options.reply ?? '翻译后的思考摘要'}</translation>`]
  })
  const runtime = {
    connection: {
      hiddenSessions: options.hiddenSessions ?? true,
      newSession: vi.fn(async () => ({ sessionId: 'hidden-1', config: defaultConfig })),
      setConfigOption,
      collect,
      cancel: vi.fn(async () => {}),
      removeHidden: vi.fn(async () => {}),
    },
  } as unknown as HiddenRuntime
  return { runtime, setConfigOption, collect }
}

describe('resolveThoughtTranslationTarget', () => {
  it('falls back to the session agent small model when pinned lightModel is unavailable', () => {
    const info: Record<string, LightAgentCandidateInfo | null> = {
      'claude-code': {
        agentId: 'claude-code',
        usable: false,
        version: null,
        runtimeHiddenSessions: null,
      },
      codex: { agentId: 'codex', usable: true, version: null, runtimeHiddenSessions: true },
    }
    const target = resolveThoughtTranslationTarget({
      lightModel: { mode: 'pinned', agentId: 'claude-code', model: 'claude-haiku-4-5' },
      thinkingTranslationModel: { mode: 'follow' },
      sessionAgentId: 'codex',
      sessionAgentAvailable: true,
      sessionModel: 'gpt-5.5',
      preferredAgentId: 'codex',
      fallbackLightAgentId: 'codex',
      inspect: (id) => info[id] ?? null,
    })

    expect(target).toEqual({
      agentId: 'codex',
      model: { small: true, model: 'gpt-5.5' },
    })
  })

  it('uses fallbackLightAgentId when pinned lightModel is unavailable and session agent lacks hidden sessions', () => {
    const info: Record<string, LightAgentCandidateInfo | null> = {
      'claude-code': {
        agentId: 'claude-code',
        usable: false,
        version: null,
        runtimeHiddenSessions: null,
      },
      antigravity: {
        agentId: 'antigravity',
        usable: true,
        version: '1.5.10',
        runtimeHiddenSessions: false,
      },
      pi: { agentId: 'pi', usable: true, version: null, runtimeHiddenSessions: true },
    }
    const target = resolveThoughtTranslationTarget({
      lightModel: { mode: 'pinned', agentId: 'claude-code', model: 'claude-haiku-4-5' },
      sessionAgentId: 'antigravity',
      sessionAgentAvailable: true,
      sessionModel: 'gemini-2.5-pro',
      preferredAgentId: 'antigravity',
      fallbackLightAgentId: 'pi',
      inspect: (id) => info[id] ?? null,
    })

    expect(target).toEqual({
      agentId: 'pi',
      model: { small: true, model: null },
    })
  })
})

describe('runThoughtTranslationWithFallback', () => {
  it('falls back to the active session small model when pinned lightModel is statically unavailable', async () => {
    const codex = makeRuntime({ reply: 'Codex 小模型译文' })
    const ensureReady = vi.fn(async (id: AgentId) => {
      if (id === 'codex') return codex.runtime
      throw new Error(`Unexpected ensureReady(${id})`)
    })
    const logs: string[] = []

    const result = await runThoughtTranslationWithFallback({
      lightModel: { mode: 'pinned', agentId: 'claude-code', model: 'claude-haiku-4-5' },
      thinkingTranslationModel: { mode: 'follow' },
      sessionAgentId: 'codex',
      sessionAgentAvailable: true,
      sessionModel: 'gpt-5.5',
      preferredAgentId: 'codex',
      fallbackLightAgentId: 'codex',
      inspect: (id) =>
        id === 'claude-code'
          ? { agentId: id, usable: false, version: null, runtimeHiddenSessions: null }
          : { agentId: id, usable: true, version: null, runtimeHiddenSessions: true },
      dir: '/tmp/reports',
      text: 'Checking the test output.',
      language: 'zh-CN',
      ensureReady,
      agentName,
      log: (line) => logs.push(line),
    })

    expect(result).toEqual({
      translation: 'Codex 小模型译文',
      model: 'GPT-5.5 mini',
      agentId: 'codex',
      agent: 'Codex',
      fallbackFrom: 'Claude Code',
    })
    expect(ensureReady).toHaveBeenCalledTimes(1)
    expect(ensureReady).toHaveBeenCalledWith('codex')
    expect(codex.setConfigOption).toHaveBeenCalledWith('hidden-1', 'model', 'gpt-5.5-mini')
    expect(logs.some((line) => line.includes('Claude Code'))).toBe(true)
  })

  it('falls back cleanly when pinned lightModel fails ensureReady (e.g. Windows claude.cmd)', async () => {
    const codex = makeRuntime({ reply: '回退后的译文' })
    const ensureReady = vi.fn(async (id: AgentId) => {
      if (id === 'claude-code') {
        throw new Error(
          'Claude Code found C:\\npm\\claude.cmd, which cannot be run without a shell.',
        )
      }
      return codex.runtime
    })
    const logs: string[] = []

    const result = await runThoughtTranslationWithFallback({
      lightModel: { mode: 'pinned', agentId: 'claude-code', model: 'claude-haiku-4-5' },
      thinkingTranslationModel: { mode: 'follow' },
      sessionAgentId: 'codex',
      sessionAgentAvailable: true,
      sessionModel: 'gpt-5.5',
      preferredAgentId: 'codex',
      fallbackLightAgentId: 'codex',
      inspect: (id) => ({
        agentId: id,
        usable: true,
        version: null,
        runtimeHiddenSessions: null,
      }),
      dir: '/tmp/reports',
      text: 'Investigating path normalization.',
      language: 'zh-CN',
      ensureReady,
      agentName,
      log: (line) => logs.push(line),
    })

    expect(result).toEqual({
      translation: '回退后的译文',
      model: 'GPT-5.5 mini',
      agentId: 'codex',
      agent: 'Codex',
      fallbackFrom: 'Claude Code',
    })
    expect(ensureReady).toHaveBeenNthCalledWith(1, 'claude-code')
    expect(ensureReady).toHaveBeenNthCalledWith(2, 'codex')
    expect(logs.some((line) => line.includes('claude.cmd'))).toBe(true)
  })

  it('falls back from a failing dedicated thinkingTranslationModel to lightModel and beyond', async () => {
    const pi = makeRuntime({
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'pi-pro',
          choices: [
            { value: 'pi-pro', name: 'Pi Pro' },
            { value: 'pi-flash', name: 'Pi Flash' },
          ],
        },
      ],
      reply: 'Pi 回退译文',
    })
    const ensureReady = vi.fn(async (id: AgentId) => {
      if (id === 'codex') throw new Error('codex binary missing')
      if (id === 'claude-code') throw new Error('claude.cmd unsupported')
      return pi.runtime
    })

    const result = await runThoughtTranslationWithFallback({
      lightModel: { mode: 'pinned', agentId: 'claude-code', model: 'claude-haiku-4-5' },
      thinkingTranslationModel: { mode: 'pinned', agentId: 'codex', model: 'gpt-5.5-mini' },
      thinkingTranslationAgentAvailable: true,
      sessionAgentId: 'antigravity',
      sessionAgentAvailable: true,
      sessionModel: 'gemini-2.5-pro',
      preferredAgentId: 'antigravity',
      fallbackLightAgentId: 'pi',
      fallbackCandidates: ['pi'],
      inspect: (id) =>
        id === 'antigravity'
          ? { agentId: id, usable: true, version: '1.5.10', runtimeHiddenSessions: false }
          : { agentId: id, usable: true, version: null, runtimeHiddenSessions: null },
      dir: '/tmp/reports',
      text: 'Comparing fallback paths.',
      language: 'zh-CN',
      ensureReady,
      agentName,
      log: () => {},
    })

    expect(result).toEqual({
      translation: 'Pi 回退译文',
      model: 'Pi Flash',
      agentId: 'pi',
      agent: 'Pi',
      fallbackFrom: 'Codex',
    })
  })

  it('falls back when thinkingTranslationModel pins a retired model (light.noModel)', async () => {
    const codex = makeRuntime({ reply: '小模型回退译文' })
    const result = await runThoughtTranslationWithFallback({
      lightModel: { mode: 'small' },
      thinkingTranslationModel: { mode: 'pinned', agentId: 'codex', model: 'gpt-4-retired' },
      thinkingTranslationAgentAvailable: true,
      sessionAgentId: 'codex',
      sessionAgentAvailable: true,
      sessionModel: 'gpt-5.5',
      preferredAgentId: 'codex',
      fallbackLightAgentId: 'codex',
      inspect: (id) => ({
        agentId: id,
        usable: true,
        version: null,
        runtimeHiddenSessions: true,
      }),
      dir: '/tmp/reports',
      text: 'Verifying model fallback.',
      language: 'zh-CN',
      ensureReady: async () => codex.runtime,
      agentName,
      log: () => {},
    })

    expect(result).toEqual({
      translation: '小模型回退译文',
      model: 'GPT-5.5 mini',
      agentId: 'codex',
      agent: 'Codex',
      fallbackFrom: 'Codex · gpt-4-retired',
    })
  })

  it('throws HiddenLightTargetError with cause when pinned lightModel fails and no fallback exists', async () => {
    const cliError = new Error('Claude Code found claude.cmd, which cannot be run without a shell.')
    const error = await runThoughtTranslationWithFallback({
      lightModel: { mode: 'pinned', agentId: 'claude-code', model: 'claude-haiku-4-5' },
      thinkingTranslationModel: { mode: 'follow' },
      sessionAgentId: 'antigravity',
      sessionAgentAvailable: true,
      sessionModel: 'gemini-2.5-pro',
      preferredAgentId: 'antigravity',
      fallbackLightAgentId: null,
      inspect: (id) =>
        id === 'claude-code'
          ? { agentId: id, usable: true, version: null, runtimeHiddenSessions: null }
          : { agentId: id, usable: true, version: '1.5.10', runtimeHiddenSessions: false },
      dir: '/tmp/reports',
      text: 'Thinking step.',
      language: 'zh-CN',
      ensureReady: async () => {
        throw cliError
      },
      agentName,
      log: () => {},
    }).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(HiddenLightTargetError)
    const targetError = error as HiddenLightTargetError
    expect(targetError.kind).toBe('pinned-unavailable')
    expect(targetError.agentId).toBe('claude-code')
    expect(targetError.cause).toBe(cliError)
  })

  it('re-throws real translation execution errors as HiddenLightExecutionError', async () => {
    const boom = new Error('upstream 503')
    const codex = makeRuntime({ collectError: boom })
    const error = await runThoughtTranslationWithFallback({
      lightModel: { mode: 'small' },
      thinkingTranslationModel: { mode: 'pinned', agentId: 'codex', model: 'gpt-5.5-mini' },
      thinkingTranslationAgentAvailable: true,
      sessionAgentId: 'codex',
      sessionAgentAvailable: true,
      sessionModel: 'gpt-5.5',
      preferredAgentId: 'codex',
      fallbackLightAgentId: 'codex',
      inspect: (id) => ({
        agentId: id,
        usable: true,
        version: null,
        runtimeHiddenSessions: true,
      }),
      dir: '/tmp/reports',
      text: 'Thinking step.',
      language: 'zh-CN',
      ensureReady: async () => codex.runtime,
      agentName,
      log: () => {},
    }).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(HiddenLightExecutionError)
    expect((error as HiddenLightExecutionError).agentId).toBe('codex')
    expect((error as HiddenLightExecutionError).cause).toBe(boom)
  })
})

describe('translationFailureLog', () => {
  const text = 'Drafts the unannounced Lighthouse launch plan.\nThen it mails the board.'
  const line = (error: unknown): string =>
    translationFailureLog(error, { what: 'a listing', text, activeAgentId: 'codex', agentName })

  it('names why no agent could translate', () => {
    expect(line(new HiddenLightTargetError('no-agent'))).toBe(
      'could not translate a listing: no-agent',
    )
    expect(
      line(
        new HiddenLightTargetError('pinned-unavailable', {
          agentId: 'claude-code',
          skippedAgents: ['pi'],
          cause: new Error('spawn claude ENOENT'),
        }),
      ),
    ).toBe(
      'could not translate a listing: pinned-unavailable; chosen agent Claude Code; ' +
        'cannot run hidden sessions: Pi; spawn claude ENOENT',
    )
  })

  it('keeps the reason a run failed', () => {
    expect(line(new HiddenLightExecutionError('pi', new Error('upstream 503')))).toBe(
      'Pi: could not translate a listing: upstream 503',
    )
    expect(line({ code: 'x' })).not.toContain('undefined')
  })

  it('leaves out keys and a reason that quotes the text', () => {
    const key = `sk-${'a1b2c3d4'.repeat(4)}`
    expect(line(new Error(`401 for ${key}`))).not.toContain(key)
    const quoted = line(new Error(`Bad request: {"prompt":"Drafts the unannounced Lighth"}`))
    expect(quoted).toContain('Codex: could not translate a listing')
    expect(quoted).not.toContain('Lighth')
    const long = line(new Error(`boom ${'z'.repeat(5_000)}`))
    expect(long.length).toBeLessThan(300)
  })
})
