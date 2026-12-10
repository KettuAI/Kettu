import { describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption } from '@shared/thread'
import { currentLocale, setLocale } from './i18n'
import {
  COMMIT_MESSAGE_ERROR_KEYS,
  formatHiddenLightTargetError,
  formatLightFallbackFrom,
  HiddenLightExecutionError,
  HiddenLightTargetError,
  inspectLightAgent,
  lightTarget,
  PULL_REQUEST_DRAFT_ERROR_KEYS,
  REPORT_DRAFT_ERROR_KEYS,
  resolveHiddenLightTargets,
  runHiddenLightTask,
  SESSION_TITLE_ERROR_KEYS,
  THOUGHT_TRANSLATION_ERROR_KEYS,
  type LightAgentCandidateInfo,
  type LightAgentInspector,
} from './light-model'
import { LocalizedError } from './localized-error'
import { pickModel } from './outline-titles'
import type { HiddenRuntime } from './reports'

const AGENT_NAMES: Record<string, string> = {
  antigravity: 'Google Antigravity',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  pi: 'Pi',
}

function agentName(agentId: AgentId): string {
  return AGENT_NAMES[agentId] ?? agentId
}

function fakeRuntime(hiddenSessions: boolean): HiddenRuntime {
  return {
    connection: {
      hiddenSessions,
      newSession: vi.fn(),
      setConfigOption: vi.fn(),
      collect: vi.fn(),
      cancel: vi.fn(),
      removeHidden: vi.fn(),
    },
  } as unknown as HiddenRuntime
}

const config: ConfigOption[] = [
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

describe('lightTarget and inspectLightAgent', () => {
  it('picks small, session, and pinned model targets as configured', () => {
    const small = lightTarget({ mode: 'small' }, 'codex', 'gpt-5.5')
    expect(small).toEqual({ agentId: 'codex', model: { small: true, model: 'gpt-5.5' } })
    expect(pickModel(config, small.model)).toBe('gpt-5.5-mini')

    const session = lightTarget({ mode: 'session' }, 'codex', 'gpt-5.5')
    expect(session).toEqual({ agentId: 'codex', model: { small: false, model: 'gpt-5.5' } })
    expect(pickModel(config, session.model)).toBe('gpt-5.5')

    const pinned = lightTarget(
      { mode: 'pinned', agentId: 'codex', model: 'gpt-5.5-mini' },
      'claude-code',
      'claude-opus-4-6',
    )
    expect(pinned).toEqual({
      agentId: 'codex',
      model: { small: false, model: 'gpt-5.5-mini', pinned: true },
    })
    expect(lightTarget({ mode: 'small' }, null, null)).toBeNull()
  })

  it('inspects usability, version, and runtime hidden-session state consistently', () => {
    const inspector: LightAgentInspector = {
      has: (id) => id !== 'gemini',
      isDisabled: (id) => id === 'pi',
      status: (id) => {
        if (id === 'claude-code') {
          return { registered: true, uninstalled: false, hidden: false, state: 'not-installed' }
        }
        if (id === 'codex') {
          return {
            registered: true,
            uninstalled: false,
            hidden: false,
            state: 'ready',
            version: '0.2.0',
          }
        }
        return { registered: true, uninstalled: false, hidden: true, state: 'available' }
      },
      runtime: (id) => (id === 'codex' ? fakeRuntime(true) : null),
    }

    expect(inspectLightAgent(inspector, 'gemini')).toBeNull()
    expect(inspectLightAgent(inspector, 'pi')).toBeNull()
    expect(inspectLightAgent(inspector, 'claude-code')).toEqual({
      agentId: 'claude-code',
      usable: false,
      version: null,
      runtimeHiddenSessions: null,
    })
    expect(inspectLightAgent(inspector, 'codex')).toEqual({
      agentId: 'codex',
      usable: true,
      version: '0.2.0',
      runtimeHiddenSessions: true,
    })
    expect(inspectLightAgent(inspector, 'antigravity')?.usable).toBe(false)
  })
})

describe('resolveHiddenLightTargets', () => {
  it('falls back to small-model candidates when pinned agent is statically unavailable', () => {
    const info: Record<string, LightAgentCandidateInfo | null> = {
      'claude-code': {
        agentId: 'claude-code',
        usable: false,
        version: null,
        runtimeHiddenSessions: null,
      },
      codex: { agentId: 'codex', usable: true, version: null, runtimeHiddenSessions: true },
      pi: { agentId: 'pi', usable: true, version: null, runtimeHiddenSessions: true },
    }
    const resolved = resolveHiddenLightTargets({
      setting: { mode: 'pinned', agentId: 'claude-code', model: 'claude-haiku-4-5' },
      preferredAgentId: 'codex',
      preferredModel: 'gpt-5.5',
      candidates: ['pi'],
      inspect: (id) => info[id] ?? null,
    })

    expect(resolved).toEqual({
      kind: 'targets',
      targets: [
        // Fallback uses small: true to avoid silently burning the session's expensive primary model.
        { agentId: 'codex', model: { small: true, model: 'gpt-5.5' } },
        { agentId: 'pi', model: { small: true, model: null } },
      ],
      skippedUnsupported: [],
      pinnedFallback: {
        agentId: 'claude-code',
        model: 'claude-haiku-4-5',
        reason: 'unavailable',
      },
    })
  })

  it('falls back when pinned agent does not support hidden sessions', () => {
    const info: Record<string, LightAgentCandidateInfo | null> = {
      antigravity: {
        agentId: 'antigravity',
        usable: true,
        version: '1.5.10',
        runtimeHiddenSessions: null,
      },
      codex: { agentId: 'codex', usable: true, version: null, runtimeHiddenSessions: true },
    }
    const resolved = resolveHiddenLightTargets({
      setting: { mode: 'pinned', agentId: 'antigravity', model: 'gemini-2.5-flash' },
      preferredAgentId: 'antigravity',
      preferredModel: 'gemini-2.5-pro',
      candidates: ['codex'],
      inspect: (id) => info[id] ?? null,
    })

    expect(resolved).toEqual({
      kind: 'targets',
      targets: [{ agentId: 'codex', model: { small: true, model: null } }],
      skippedUnsupported: ['antigravity'],
      pinnedFallback: {
        agentId: 'antigravity',
        model: 'gemini-2.5-flash',
        reason: 'unsupported',
      },
    })
  })

  it('orders pinned primary first and appends small-model fallbacks when pinned agent looks usable', () => {
    const info: Record<string, LightAgentCandidateInfo | null> = {
      'claude-code': {
        agentId: 'claude-code',
        usable: true,
        version: null,
        runtimeHiddenSessions: null,
      },
      codex: { agentId: 'codex', usable: true, version: null, runtimeHiddenSessions: true },
    }
    const resolved = resolveHiddenLightTargets({
      setting: { mode: 'pinned', agentId: 'claude-code', model: 'claude-haiku-4-5' },
      preferredAgentId: 'codex',
      preferredModel: 'gpt-5.5',
      candidates: ['claude-code'],
      inspect: (id) => info[id] ?? null,
    })

    expect(resolved).toEqual({
      kind: 'targets',
      targets: [
        {
          agentId: 'claude-code',
          model: { small: false, model: 'claude-haiku-4-5', pinned: true },
        },
        { agentId: 'codex', model: { small: true, model: 'gpt-5.5' } },
        { agentId: 'claude-code', model: { small: true, model: null } },
      ],
      skippedUnsupported: [],
      pinnedFallback: null,
    })
  })

  it('returns pinned-unavailable when pinned agent is unusable and no fallback exists', () => {
    const resolved = resolveHiddenLightTargets({
      setting: { mode: 'pinned', agentId: 'claude-code', model: 'claude-haiku-4-5' },
      preferredAgentId: 'antigravity',
      candidates: ['antigravity'],
      inspect: (id) =>
        id === 'antigravity'
          ? {
              agentId: 'antigravity',
              usable: true,
              version: '1.5.10',
              runtimeHiddenSessions: false,
            }
          : { agentId: id, usable: false, version: null, runtimeHiddenSessions: null },
    })

    expect(resolved).toEqual({
      kind: 'pinned-unavailable',
      agentId: 'claude-code',
      skippedAgents: ['antigravity'],
    })
  })
})

describe('runHiddenLightTask', () => {
  it('falls back when pinned ensureReady fails and never retries the broken pinned agent', async () => {
    const logs: string[] = []
    const ensureReady = vi.fn(async (id: AgentId) => {
      if (id === 'claude-code') {
        throw new Error('Claude Code found claude.cmd, which cannot be run without a shell.')
      }
      return fakeRuntime(true)
    })
    const run = vi.fn(async (_runtime, target) => `ran:${target.agentId}:${target.model.small}`)

    const result = await runHiddenLightTask({
      setting: { mode: 'pinned', agentId: 'claude-code', model: 'claude-haiku-4-5' },
      preferredAgentId: 'codex',
      preferredModel: 'gpt-5.5',
      candidates: ['claude-code', 'codex'],
      inspect: (agentId) => ({
        agentId,
        usable: true,
        version: null,
        runtimeHiddenSessions: null,
      }),
      ensureReady,
      agentName,
      log: (line) => logs.push(line),
      run,
    })

    expect(result).toEqual({
      target: { agentId: 'codex', model: { small: true, model: 'gpt-5.5' } },
      value: 'ran:codex:true',
      fallback: {
        agentId: 'claude-code',
        model: 'claude-haiku-4-5',
        reason: 'ensure-ready-failed',
      },
    })
    expect(ensureReady).toHaveBeenCalledTimes(2)
    expect(ensureReady).toHaveBeenNthCalledWith(1, 'claude-code')
    expect(ensureReady).toHaveBeenNthCalledWith(2, 'codex')
    expect(logs.some((line) => line.includes('claude.cmd') && line.includes('falling back'))).toBe(
      true,
    )
  })

  it('falls back to small model on light.noModel and formats same-agent fallback provenance', async () => {
    const logs: string[] = []
    const run = vi.fn(async (_runtime, target) => {
      if (target.model.pinned) {
        throw new LocalizedError({ key: 'light.noModel', params: { model: 'gpt-4-retired' } })
      }
      return 'ok'
    })

    const result = await runHiddenLightTask({
      setting: { mode: 'pinned', agentId: 'codex', model: 'gpt-4-retired' },
      preferredAgentId: 'codex',
      preferredModel: 'gpt-5.5',
      candidates: [],
      inspect: (agentId) => ({
        agentId,
        usable: true,
        version: null,
        runtimeHiddenSessions: true,
      }),
      ensureReady: async () => fakeRuntime(true),
      agentName,
      log: (line) => logs.push(line),
      run,
    })

    expect(result.target).toEqual({ agentId: 'codex', model: { small: true, model: 'gpt-5.5' } })
    expect(result.fallback).toEqual({
      agentId: 'codex',
      model: 'gpt-4-retired',
      reason: 'model-unavailable',
    })
    expect(formatLightFallbackFrom(result.fallback!, result.target.agentId, agentName)).toBe(
      'Codex · gpt-4-retired',
    )
    expect(logs.some((line) => line.includes('gpt-4-retired'))).toBe(true)
  })

  it('falls back when pinned agent lacks hiddenSessions at runtime', async () => {
    const ensureReady = vi.fn(async (id: AgentId) =>
      id === 'antigravity' ? fakeRuntime(false) : fakeRuntime(true),
    )

    const result = await runHiddenLightTask({
      setting: { mode: 'pinned', agentId: 'antigravity', model: 'gemini-2.5-flash' },
      preferredAgentId: 'antigravity',
      candidates: ['codex'],
      inspect: (agentId) => ({
        agentId,
        usable: true,
        version: null,
        runtimeHiddenSessions: null,
      }),
      ensureReady,
      agentName,
      log: () => {},
      run: async (_runtime, target) => target.agentId,
    })

    expect(result.value).toBe('codex')
    expect(result.fallback).toEqual({
      agentId: 'antigravity',
      model: 'gemini-2.5-flash',
      reason: 'unsupported',
    })
  })

  it('preserves pinned ensureReady error cause when no fallback agent succeeds', async () => {
    const cause = new Error('Claude Code found claude.cmd, which cannot be run without a shell.')
    const error = await runHiddenLightTask({
      setting: { mode: 'pinned', agentId: 'claude-code', model: 'claude-haiku-4-5' },
      preferredAgentId: 'antigravity',
      candidates: ['antigravity'],
      inspect: (agentId) =>
        agentId === 'claude-code'
          ? { agentId, usable: true, version: null, runtimeHiddenSessions: null }
          : { agentId, usable: true, version: '1.5.10', runtimeHiddenSessions: false },
      ensureReady: async () => {
        throw cause
      },
      agentName,
      log: () => {},
      run: async () => 'never',
    }).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(HiddenLightTargetError)
    const targetError = error as HiddenLightTargetError
    expect(targetError.kind).toBe('pinned-unavailable')
    expect(targetError.agentId).toBe('claude-code')
    expect(targetError.cause).toBe(cause)
  })

  it('does not attach a fallback agent error as the statically unavailable pinned agent cause', async () => {
    const error = await runHiddenLightTask({
      setting: { mode: 'pinned', agentId: 'claude-code', model: 'claude-haiku-4-5' },
      preferredAgentId: 'codex',
      candidates: ['codex'],
      inspect: (agentId) =>
        agentId === 'claude-code'
          ? { agentId, usable: false, version: null, runtimeHiddenSessions: null }
          : { agentId, usable: true, version: null, runtimeHiddenSessions: null },
      ensureReady: async () => {
        throw new Error('Codex binary exited early')
      },
      agentName,
      log: () => {},
      run: async () => 'never',
    }).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(HiddenLightTargetError)
    const targetError = error as HiddenLightTargetError
    expect(targetError.kind).toBe('pinned-unavailable')
    expect(targetError.agentId).toBe('claude-code')
    expect(targetError.cause).toBeUndefined()
  })

  it('re-throws real execution errors without silently switching agents', async () => {
    const ensureReady = vi.fn(async () => fakeRuntime(true))
    const timeout = new Error('model timed out')

    const error = await runHiddenLightTask({
      setting: { mode: 'pinned', agentId: 'claude-code', model: 'claude-haiku-4-5' },
      preferredAgentId: 'codex',
      candidates: ['codex'],
      inspect: (agentId) => ({
        agentId,
        usable: true,
        version: null,
        runtimeHiddenSessions: true,
      }),
      ensureReady,
      agentName,
      log: () => {},
      run: async () => {
        throw timeout
      },
    }).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(HiddenLightExecutionError)
    expect((error as HiddenLightExecutionError).agentId).toBe('claude-code')
    expect((error as HiddenLightExecutionError).cause).toBe(timeout)
    expect(ensureReady).toHaveBeenCalledTimes(1)
  })

  it('falls back across automatic candidates when the first candidate fails ensureReady', async () => {
    const ensureReady = vi.fn(async (id: AgentId) => {
      if (id === 'claude-code') throw new Error('boom')
      return fakeRuntime(true)
    })

    const result = await runHiddenLightTask({
      setting: { mode: 'small' },
      preferredAgentId: 'claude-code',
      candidates: ['codex'],
      inspect: (agentId) => ({
        agentId,
        usable: true,
        version: null,
        runtimeHiddenSessions: null,
      }),
      ensureReady,
      agentName,
      log: () => {},
      run: async (_runtime, target) => target.agentId,
    })

    expect(result.value).toBe('codex')
    expect(result.fallback).toBeNull()
  })
})

describe('formatHiddenLightTargetError', () => {
  const keySets = [
    COMMIT_MESSAGE_ERROR_KEYS,
    PULL_REQUEST_DRAFT_ERROR_KEYS,
    REPORT_DRAFT_ERROR_KEYS,
    THOUGHT_TRANSLATION_ERROR_KEYS,
    SESSION_TITLE_ERROR_KEYS,
  ]

  it('points explicitly to Settings > General > Model for lightweight tasks in en and zh-CN', () => {
    const prev = currentLocale() === 'zh-CN' ? 'zh-CN' : 'en'
    try {
      setLocale('en')
      for (const keys of keySets) {
        const noAgent = formatHiddenLightTargetError(
          new HiddenLightTargetError('no-agent'),
          keys,
          agentName,
        )
        const pinnedUnavailable = formatHiddenLightTargetError(
          new HiddenLightTargetError('pinned-unavailable', { agentId: 'claude-code' }),
          keys,
          agentName,
        )
        const pinnedUnavailableReason = formatHiddenLightTargetError(
          new HiddenLightTargetError('pinned-unavailable', {
            agentId: 'claude-code',
            cause: new Error('claude.cmd needs a shell'),
          }),
          keys,
          agentName,
        )
        const pinnedUnsupported = formatHiddenLightTargetError(
          new HiddenLightTargetError('pinned-unsupported', { agentId: 'antigravity' }),
          keys,
          agentName,
        )
        for (const text of [
          noAgent,
          pinnedUnavailable,
          pinnedUnavailableReason,
          pinnedUnsupported,
        ]) {
          expect(text).toContain('Settings › General › Model for lightweight tasks')
        }
        expect(pinnedUnavailable).toContain('Claude Code')
        expect(pinnedUnavailableReason).toContain('Claude Code')
        expect(pinnedUnavailableReason).toContain('claude.cmd needs a shell')
      }

      setLocale('zh-CN')
      for (const keys of keySets) {
        const noAgent = formatHiddenLightTargetError(
          new HiddenLightTargetError('no-agent'),
          keys,
          agentName,
        )
        const pinnedUnavailable = formatHiddenLightTargetError(
          new HiddenLightTargetError('pinned-unavailable', { agentId: 'claude-code' }),
          keys,
          agentName,
        )
        const pinnedUnavailableReason = formatHiddenLightTargetError(
          new HiddenLightTargetError('pinned-unavailable', {
            agentId: 'claude-code',
            cause: new Error('claude.cmd 不经 Shell 无法运行'),
          }),
          keys,
          agentName,
        )
        const pinnedUnsupported = formatHiddenLightTargetError(
          new HiddenLightTargetError('pinned-unsupported', { agentId: 'antigravity' }),
          keys,
          agentName,
        )
        for (const text of [
          noAgent,
          pinnedUnavailable,
          pinnedUnavailableReason,
          pinnedUnsupported,
        ]) {
          expect(text).toContain('设置 › 通用 › 轻量任务的模型')
        }
        expect(pinnedUnavailableReason).toContain('Claude Code')
        expect(pinnedUnavailableReason).toContain('claude.cmd 不经 Shell 无法运行')
      }
    } finally {
      setLocale(prev)
    }
  })
})
