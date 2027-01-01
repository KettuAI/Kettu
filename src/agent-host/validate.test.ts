import { describe, expect, it } from 'vitest'
import { HOST_METHODS, THOUGHT_TRANSLATE_MAX_CHARS } from '@shared/agent-host'
import { REMOVED_PLUGIN_METHODS } from '@shared/removed-methods'
import { buildSshRevokeLeaseParams } from '@shared/ssh-vault'
import { AcpMessages, acpModelRequests } from './model-requests/acp-messages'
import { antigravityModelRequests, parseAgyTranscript } from './model-requests/antigravity'
import { parseClaudeTranscript } from './model-requests/claude-transcript'
import { clineTurns } from './model-requests/cline'
import { parseCodexRollout } from './model-requests/codex-rollout'
import { parseOpenCodeMessages } from './model-requests/opencode'
import { parsePiTranscript } from './model-requests/pi'
import type { RequestsTarget } from './model-requests/reader'
import { tempFolder } from './testing/temp'
import { createValidators } from './validate'
import { promptContent } from './validate/sessions'

const posix = createValidators('darwin')
const windows = createValidators('win32')

function rejects(run: () => unknown): void {
  expect(run).toThrow(expect.objectContaining({ code: 'invalid_params' }))
}

describe('createValidators', () => {
  it('has a validator for every method', () => {
    expect(Object.keys(posix).sort()).toEqual([...HOST_METHODS].sort())
  })

  it('accepts methods without params with nothing, null or an empty object', () => {
    expect(posix['agents.list'](undefined)).toBeUndefined()
    expect(posix['agents.list'](null)).toBeUndefined()
    expect(posix['agents.list']({})).toBeUndefined()
    rejects(() => posix['agents.list']({ extra: 1 }))
  })

  it('takes no repository or anything else for a star, which is always Kettu’s own', () => {
    for (const method of ['star.state', 'star.add', 'star.dismiss', 'star.opened'] as const) {
      expect(posix[method](undefined)).toBeUndefined()
      rejects(() => posix[method]({ repository: 'someone/else' }))
      rejects(() => posix[method]({ args: ['repo', 'delete'] }))
    }
  })

  it('returns only the known fields', () => {
    expect(posix['sessions.open']({ sessionId: 's', other: 'x' })).toEqual({ sessionId: 's' })
    expect(posix['agents.check']({})).toEqual({})
    expect(posix['agents.check']({ agentId: 'codex' })).toEqual({ agentId: 'codex' })
  })

  it('checks types, required fields and lengths', () => {
    rejects(() => posix['sessions.open']({}))
    rejects(() => posix['sessions.open']({ sessionId: 1 }))
    rejects(() => posix['sessions.open']({ sessionId: '' }))
    rejects(() => posix['sessions.open']({ sessionId: 'x'.repeat(257) }))
    rejects(() => posix['sessions.open']('s'))
    rejects(() => posix['sessions.open']([]))
    rejects(() => posix['agents.logout']({ agentId: 'unknown-agent' }))
    expect(posix['agents.clearCredentials']({ agentId: 'codebuddy' })).toEqual({
      agentId: 'codebuddy',
    })
    rejects(() => posix['agents.clearCredentials']({ agentId: 'unknown-agent' }))
  })

  it('opens only an Office file inside the project, and saves back by id and version', () => {
    const open = posix['artifacts.openOfficeFile']
    expect(open({ projectPath: '/p', path: 'finance/budget.xlsx', sync: false })).toEqual({
      projectPath: '/p',
      path: 'finance/budget.xlsx',
      sync: false,
    })
    rejects(() => open({ projectPath: '/p', path: '../budget.xlsx', sync: false }))
    rejects(() => open({ projectPath: '/p', path: '/etc/budget.xlsx', sync: false }))
    rejects(() => open({ projectPath: '/p', path: 'notes.txt', sync: false }))
    rejects(() => open({ projectPath: '/p', path: '.git/x.docx', sync: false }))
    rejects(() => open({ projectPath: '/p', path: 'a.docx' }))
    const back = posix['artifacts.saveBack']
    const id = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
    expect(back({ id, version: 2, extra: 1 })).toEqual({ id, version: 2 })
    expect(back({ id, version: 2, sync: true, ask: false })).toEqual({
      id,
      version: 2,
      sync: true,
      ask: false,
    })
    expect(back({ id, version: 2, replace: true })).toEqual({ id, version: 2, replace: true })
    rejects(() => back({ id: 'nope', version: 2 }))
    rejects(() => back({ id, version: 2, ask: 'no' }))
    rejects(() => back({ id, version: 2, replace: 1 }))
    const summary = posix['artifacts.officeSummary']
    expect(summary({ projectPath: '/p', path: 'deck.pptx' })).toEqual({
      projectPath: '/p',
      path: 'deck.pptx',
    })
    rejects(() => summary({ projectPath: '/p', path: '../deck.pptx' }))
    rejects(() => summary({ projectPath: '/p', path: 'deck.key' }))
  })

  it('takes nothing for the idle sessions’ rule, which the host decides alone', () => {
    expect(posix['sessions.idleRelease'](undefined)).toBeUndefined()
    expect(posix['sessions.idleRelease']({})).toBeUndefined()
    rejects(() => posix['sessions.idleRelease']({ memory: 'plenty' }))
    rejects(() => posix['sessions.idleRelease']({ fallback: ['2.1.325'] }))
  })

  it('takes no parameters for host.load.watch and host.load.unwatch', () => {
    for (const method of ['host.load.watch', 'host.load.unwatch'] as const) {
      expect(posix[method](undefined)).toBeUndefined()
      expect(posix[method]({})).toBeUndefined()
      expect(windows[method](undefined)).toBeUndefined()
      rejects(() => posix[method]({ power: true }))
    }
  })

  it('takes a bounded list of session ids for the running work ending them would stop', () => {
    expect(posix['sessions.runningWork']({ sessionIds: ['a', 'b'], other: 1 })).toEqual({
      sessionIds: ['a', 'b'],
    })
    expect(posix['sessions.runningWork']({ sessionIds: [] })).toEqual({ sessionIds: [] })
    rejects(() => posix['sessions.runningWork']({}))
    rejects(() => posix['sessions.runningWork']({ sessionIds: 'a' }))
    rejects(() => posix['sessions.runningWork']({ sessionIds: [1] }))
    rejects(() => posix['sessions.runningWork']({ sessionIds: [''] }))
    rejects(() => posix['sessions.runningWork']({ sessionIds: ['x'.repeat(257)] }))
    rejects(() =>
      posix['sessions.runningWork']({ sessionIds: Array.from({ length: 10_001 }, () => 's') }),
    )
  })

  it('takes a bounded list of session ids for batch session usage lookups', () => {
    expect(posix['sessions.usages']({ sessionIds: ['a', 'b'], extra: true })).toEqual({
      sessionIds: ['a', 'b'],
    })
    expect(posix['sessions.usages']({ sessionIds: [] })).toEqual({ sessionIds: [] })
    rejects(() => posix['sessions.usages']({}))
    rejects(() => posix['sessions.usages']({ sessionIds: 'a' }))
    rejects(() => posix['sessions.usages']({ sessionIds: [42] }))
    rejects(() => posix['sessions.usages']({ sessionIds: [''] }))
    rejects(() => posix['sessions.usages']({ sessionIds: ['x'.repeat(257)] }))
    rejects(() =>
      posix['sessions.usages']({ sessionIds: Array.from({ length: 10_001 }, () => 's') }),
    )
  })

  it('takes a fork for an import only when asked', () => {
    const base = { agentId: 'claude-code', projectPath: '/p', acpSessionId: 'id' }
    expect(posix['sessions.import']({ ...base, fork: true })).toEqual({ ...base, fork: true })
    expect(posix['sessions.import']({ ...base, fork: 'yes' })).toEqual(base)
  })

  it('takes a null project for an import, but no folder with it', () => {
    const base = { agentId: 'codex', projectPath: null, acpSessionId: 'id' }
    expect(posix['sessions.import'](base)).toEqual(base)
    expect(posix['sessions.importBatch']({ items: [base] })).toEqual({ items: [base] })
    rejects(() => posix['sessions.import']({ ...base, overrideCwd: '/p' }))
    rejects(() => posix['sessions.importBatch']({ items: [{ ...base, overrideCwd: '/p' }] }))
  })

  it('archives a whole tree unless asked, as a boolean, to leave the sub-sessions', () => {
    const archive = posix['sessions.archive']
    expect(archive({ sessionId: 's' })).toEqual({ sessionId: 's' })
    expect(archive({ sessionId: 's', subSessions: false })).toEqual({
      sessionId: 's',
      subSessions: false,
    })
    rejects(() => archive({ sessionId: 's', subSessions: 'false' }))
  })

  it('takes the raw handle each request reader gives, unchanged', async () => {
    const lines = (...records: Record<string, unknown>[]) =>
      records.map((record, i) => ({ record, start: i * 100, end: i * 100 + 99 }))
    const user = { role: 'user', content: 'Hi' }
    const assistant = { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] }
    const store = new AcpMessages(() => 1_000)
    store.add('antigravity', 'out', {
      jsonrpc: '2.0',
      id: 1,
      method: 'session/prompt',
      params: { sessionId: 's', prompt: [{ type: 'text', text: 'Hi' }] },
    })
    store.add('antigravity', 'in', { jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } })
    const acp = acpModelRequests(store)
    const target: RequestsTarget = {
      agentId: 'antigravity',
      cwd: '/p',
      acpSessionId: 's',
      configDir: null,
      parentAcpSessionId: null,
    }
    // Without a transcript file, Antigravity's reader falls back to the ACP messages.
    const home = await tempFolder('kettu-raw-handles-')
    const fallback = await antigravityModelRequests({ home, fallback: acp }).page(target, null)

    const readers = {
      claude: parseClaudeTranscript(
        lines(
          { type: 'user', uuid: 'u', message: user },
          { type: 'assistant', message: { ...assistant, id: 'a' } },
        ),
      ).turns,
      codex: parseCodexRollout(
        lines(
          { type: 'response_item', payload: { type: 'message', ...user } },
          { type: 'response_item', payload: { type: 'message', ...assistant } },
        ),
      ).turns,
      pi: parsePiTranscript(
        lines({ type: 'message', message: user }, { type: 'message', message: assistant }),
      ),
      cline: clineTurns([user, assistant]),
      opencode: parseOpenCodeMessages([
        { id: 'msg_01aB', type: 'user', text: 'Hi' },
        { id: 'msg_02cD', type: 'assistant' },
      ]),
      acp: (await acp.page(target, null))!.turns,
      antigravity: parseAgyTranscript(
        lines(
          { type: 'USER_INPUT', step_index: 0, content: 'Hi' },
          { type: 'PLANNER_RESPONSE', step_index: 1, content: 'Hello' },
        ),
      ),
      antigravityFallback: fallback!.turns,
    }
    const handles = Object.fromEntries(
      Object.entries(readers).map(([name, turns]) => [name, turns[0]?.requests[0]?.raw]),
    )
    expect(handles.antigravity).toMatch(/^tr:/)
    expect(handles.antigravityFallback).toMatch(/^acp:/)

    const validate = posix['sessions.modelRequestRaw']
    for (const [name, raw] of Object.entries({ ...handles, system: 'system' })) {
      expect(validate({ sessionId: 's', raw }), name).toEqual({ sessionId: 's', raw })
    }
  })

  it.each([
    '',
    'tr:',
    'acp:',
    'tr:0-1,',
    'tr:0-1\n',
    'tr:tr:0-1',
    'acp:tr:0-1',
    '0-1,tr:2-3',
    'TR:0-1',
    ' tr:0-1',
    'file:0-1',
    'tr:../../etc/passwd',
    'acp:/etc/passwd',
    'tr:0-1/../2-3',
    'acp:msg_a/../b',
  ])('rejects the raw handle %j', (raw) => {
    rejects(() => posix['sessions.modelRequestRaw']({ sessionId: 's', raw }))
  })

  it('validates canonical GitHub references for sessions.dismissReference', () => {
    const dismiss = posix['sessions.dismissReference']
    expect(
      dismiss({
        sessionId: 's',
        url: 'https://github.com/KettuAI/Kettu/pull/3059',
        extra: true,
      }),
    ).toEqual({
      sessionId: 's',
      url: 'https://github.com/KettuAI/Kettu/pull/3059',
    })
    expect(
      dismiss({
        sessionId: 's',
        url: 'https://github.com/KettuAI/Kettu/issues/3028',
      }),
    ).toEqual({
      sessionId: 's',
      url: 'https://github.com/KettuAI/Kettu/issues/3028',
    })
    rejects(() => dismiss({ sessionId: 's', url: 'https://example.com/a/b/pull/1' }))
    rejects(() => dismiss({ sessionId: 's', url: 'file:///etc/passwd' }))
    rejects(() => dismiss({ sessionId: 's' }))
    rejects(() => dismiss({ url: 'https://github.com/KettuAI/Kettu/pull/1' }))
  })

  it('validates optional projectPath and non-negative integer since for sessions.list', () => {
    const list = posix['sessions.list']
    expect(list(undefined)).toEqual({})
    expect(list(null)).toEqual({})
    expect(list({})).toEqual({})
    expect(list({ projectPath: '/p', since: 0 })).toEqual({ projectPath: '/p', since: 0 })
    expect(list({ since: 42, extra: 'ignored' })).toEqual({ since: 42 })
    rejects(() => list({ since: -1 }))
    rejects(() => list({ since: 1.5 }))
    rejects(() => list({ since: Number.NaN }))
    rejects(() => list({ since: '1' }))
  })

  it('takes a session and a bounded task id for a background task', () => {
    for (const method of [
      'sessions.stopTask',
      'sessions.taskOutput',
      'sessions.taskLog',
    ] as const) {
      expect(posix[method]({ sessionId: 's', taskId: 'b1', other: 1 })).toEqual({
        sessionId: 's',
        taskId: 'b1',
      })
      rejects(() => posix[method]({ sessionId: 's' }))
      rejects(() => posix[method]({ sessionId: 's', taskId: '' }))
      rejects(() => posix[method]({ sessionId: 's', taskId: 'x'.repeat(257) }))
      rejects(() => posix[method]({ taskId: 'b1' }))
    }
    expect(
      posix['sessions.taskLog']({
        sessionId: 's',
        taskId: 'b1',
        maxBytes: 64 * 1024,
        beforeOffset: 4096,
      }),
    ).toEqual({
      sessionId: 's',
      taskId: 'b1',
      maxBytes: 64 * 1024,
      beforeOffset: 4096,
    })
    rejects(() => posix['sessions.taskLog']({ sessionId: 's', taskId: 'b1', maxBytes: 512 }))
    rejects(() =>
      posix['sessions.taskLog']({ sessionId: 's', taskId: 'b1', maxBytes: 512 * 1024 + 1 }),
    )
    rejects(() => posix['sessions.taskLog']({ sessionId: 's', taskId: 'b1', beforeOffset: -1 }))
  })

  it('validates sessionId and action for sessions.goalAction', () => {
    const goalAction = posix['sessions.goalAction']
    for (const action of ['pause', 'resume', 'cancel'] as const) {
      expect(goalAction({ sessionId: 's', action, extra: 1 })).toEqual({
        sessionId: 's',
        action,
      })
    }
    rejects(() => goalAction({ sessionId: 's' }))
    rejects(() => goalAction({ sessionId: 's', action: 'stop' }))
    rejects(() => goalAction({ action: 'pause' }))
  })

  it('takes a side question, its quote and the agent picked to answer it', () => {
    expect(posix['sessions.sideAsk']({ sessionId: 's', question: 'Why?', other: 1 })).toEqual({
      sessionId: 's',
      question: 'Why?',
    })
    expect(
      posix['sessions.sideAsk']({
        sessionId: 's',
        question: 'Why?',
        quote: 'This line',
        agentId: 'claude-code',
        model: 'haiku',
        effort: 'low',
        fast: true,
        mode: 'steer',
      }),
    ).toEqual({
      sessionId: 's',
      question: 'Why?',
      quote: 'This line',
      agentId: 'claude-code',
      model: 'haiku',
      effort: 'low',
      fast: true,
      mode: 'steer',
    })
    expect(posix['sessions.sideAsk']({ sessionId: 's', question: 'Why?', fast: false })).toEqual({
      sessionId: 's',
      question: 'Why?',
      fast: false,
    })
    expect(posix['sessions.sideAsk']({ sessionId: 's', question: 'Why?', mode: 'queue' })).toEqual({
      sessionId: 's',
      question: 'Why?',
      mode: 'queue',
    })
    rejects(() => posix['sessions.sideAsk']({ sessionId: 's', question: 'Why?', mode: 'now' }))
    rejects(() => posix['sessions.sideAsk']({ sessionId: 's', question: 'Why?', model: '' }))
    rejects(() => posix['sessions.sideAsk']({ sessionId: 's', question: 'Why?', model: '   ' }))
    rejects(() => posix['sessions.sideAsk']({ sessionId: 's', question: 'Why?', model: 123 }))
    rejects(() =>
      posix['sessions.sideAsk']({ sessionId: 's', question: 'Why?', model: 'm'.repeat(257) }),
    )
    rejects(() => posix['sessions.sideAsk']({ sessionId: 's', question: 'Why?', effort: '' }))
    rejects(() => posix['sessions.sideAsk']({ sessionId: 's', question: 'Why?', effort: '  ' }))
    rejects(() => posix['sessions.sideAsk']({ sessionId: 's', question: 'Why?', effort: 123 }))
    rejects(() => posix['sessions.sideAsk']({ sessionId: 's', question: 'Why?', fast: 'true' }))
    rejects(() => posix['sessions.sideAsk']({ sessionId: 's', question: '  \n ' }))
    rejects(() => posix['sessions.sideAsk']({ sessionId: 's', question: 'x'.repeat(32_001) }))
    rejects(() => posix['sessions.sideAsk']({ sessionId: 's', question: 'Why?', quote: '' }))
    rejects(() => posix['sessions.sideAsk']({ sessionId: 's', question: 'Why?', agentId: 'nope!' }))

    const validThumb = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA='
    const validBlob = 'a'.repeat(64)
    expect(
      posix['sessions.sideAsk']({
        sessionId: 's',
        question: '',
        images: [
          {
            mimeType: 'IMAGE/PNG',
            data: 'iVBORw0KGgo=',
            name: 'shot.png',
            thumb: validThumb,
            extra: 1,
          },
          {
            mimeType: 'image/webp',
            blob: validBlob,
            thumb: null,
          },
        ],
      }),
    ).toEqual({
      sessionId: 's',
      question: '',
      images: [
        { mimeType: 'image/png', data: 'iVBORw0KGgo=', name: 'shot.png', thumb: validThumb },
        { mimeType: 'image/webp', blob: validBlob, thumb: null },
      ],
    })
    expect(posix['sessions.sideAsk']({ sessionId: 's', question: 'Why?', images: [] })).toEqual({
      sessionId: 's',
      question: 'Why?',
    })
    rejects(() => posix['sessions.sideAsk']({ sessionId: 's', question: '   ', images: [] }))
    rejects(() =>
      posix['sessions.sideAsk']({ sessionId: 's', question: 'Why?', images: 'not-an-array' }),
    )
    rejects(() =>
      posix['sessions.sideAsk']({
        sessionId: 's',
        question: 'Why?',
        images: Array.from({ length: 11 }, () => ({ mimeType: 'image/png', data: 'AAAA' })),
      }),
    )
    rejects(() =>
      posix['sessions.sideAsk']({
        sessionId: 's',
        question: 'Why?',
        images: [{ mimeType: 'image/svg+xml', data: 'AAAA' }],
      }),
    )
    rejects(() =>
      posix['sessions.sideAsk']({
        sessionId: 's',
        question: 'Why?',
        images: [{ mimeType: 'application/pdf', data: 'AAAA' }],
      }),
    )
    rejects(() =>
      posix['sessions.sideAsk']({
        sessionId: 's',
        question: 'Why?',
        images: [{ mimeType: 'image/png', data: 'not base64!' }],
      }),
    )
    rejects(() =>
      posix['sessions.sideAsk']({
        sessionId: 's',
        question: 'Why?',
        images: [{ mimeType: 'image/png', data: '' }],
      }),
    )
    rejects(() =>
      posix['sessions.sideAsk']({
        sessionId: 's',
        question: 'Why?',
        images: [{ mimeType: 'image/png', blob: 'not-a-sha256' }],
      }),
    )
    rejects(() =>
      posix['sessions.sideAsk']({
        sessionId: 's',
        question: 'Why?',
        images: [{ mimeType: 'image/png', data: 'AAAA', blob: validBlob }],
      }),
    )
    rejects(() =>
      posix['sessions.sideAsk']({
        sessionId: 's',
        question: 'Why?',
        images: [{ mimeType: 'image/png' }],
      }),
    )
    rejects(() =>
      posix['sessions.sideAsk']({
        sessionId: 's',
        question: 'Why?',
        images: [{ mimeType: 'image/png', data: 'A'.repeat(5 * 1024 * 1024 + 4) }],
      }),
    )
    // Exceeds total 20 MB PROMPT_BYTES across 5 images of ~4.5 MB base64 each
    const bigImage = 'A'.repeat(4_600_000)
    rejects(() =>
      posix['sessions.sideAsk']({
        sessionId: 's',
        question: 'Why?',
        images: Array.from({ length: 5 }, () => ({ mimeType: 'image/png', data: bigImage })),
      }),
    )
    rejects(() =>
      posix['sessions.sideAsk']({
        sessionId: 's',
        question: 'Why?',
        images: [{ mimeType: 'image/png', data: 'AAAA', thumb: 'https://evil.example/a.png' }],
      }),
    )
    expect(posix['sessions.sideUnqueue']({ sessionId: 's', itemId: 'item-1', extra: 1 })).toEqual({
      sessionId: 's',
      itemId: 'item-1',
    })
    rejects(() => posix['sessions.sideUnqueue']({ sessionId: 's', itemId: '' }))
    expect(posix['sessions.sideSteer']({ sessionId: 's', itemId: 'item-1', extra: 1 })).toEqual({
      sessionId: 's',
      itemId: 'item-1',
    })
    rejects(() => posix['sessions.sideSteer']({ sessionId: 's', itemId: '' }))
    expect(posix['sessions.sideClear']({ sessionId: 's', undo: true })).toEqual({
      sessionId: 's',
      undo: true,
    })
    expect(posix['sessions.sideClear']({ sessionId: 's', undo: false })).toEqual({ sessionId: 's' })
    rejects(() => posix['sessions.sideClear']({ sessionId: 's', undo: 'yes' }))
  })

  it('takes what a side chat may do and the passage it was asked about', () => {
    expect(posix['sessions.sideAccess']({ sessionId: 's', access: 'follow', x: 1 })).toEqual({
      sessionId: 's',
      access: 'follow',
    })
    expect(posix['sessions.sideAccess']({ sessionId: 's', access: 'ask' })).toEqual({
      sessionId: 's',
      access: 'ask',
    })
    rejects(() => posix['sessions.sideAccess']({ sessionId: 's', access: 'all' }))
    rejects(() => posix['sessions.sideAccess']({ sessionId: 's' }))
    const passage = { entryId: 'e1', start: 0, end: 4 }
    expect(posix['sessions.sideMark']({ sessionId: 's', passage: { ...passage, x: 1 } })).toEqual({
      sessionId: 's',
      passage,
    })
    rejects(() => posix['sessions.sideMark']({ sessionId: 's' }))
    rejects(() => posix['sessions.sideMark']({ sessionId: 's', passage: { ...passage, end: 0 } }))
    rejects(() =>
      posix['sessions.sideMark']({ sessionId: 's', passage: { ...passage, start: -1 } }),
    )
    expect(posix['sessions.sideDigest']({ sessionId: 's', language: 'zh-CN' })).toEqual({
      sessionId: 's',
      language: 'zh-CN',
    })
  })

  it('takes an auto-compact change of a whole number or null, for all models or one', () => {
    const change = { model: 'openai/gpt-6', value: 272000 }
    expect(posix['agents.setAutoCompact']({ agentId: 'pi', change, x: 1 })).toEqual({
      agentId: 'pi',
      change,
    })
    const all = { model: null, value: null }
    expect(posix['agents.setAutoCompact']({ agentId: 'codex', change: all })).toEqual({
      agentId: 'codex',
      change: all,
    })
    const bad = (change: unknown): void =>
      rejects(() => posix['agents.setAutoCompact']({ agentId: 'codex', change }))
    bad({ model: null, value: '272000' })
    bad({ model: null, value: 0.85 })
    bad({ model: '', value: 85 })
    bad({ value: 85 })
  })

  it('takes only the two Claude Code settings, each with a value of its own kind', () => {
    const window = { setting: 'autoCompactWindow', model: 'claude-sonnet-5-5', value: 200000 }
    expect(
      posix['agents.setClaudeSetting']({ agentId: 'claude-code', change: window, x: 1 }),
    ).toEqual({ agentId: 'claude-code', change: window })
    const ttl = { setting: 'promptCacheTtl', value: null }
    expect(posix['agents.setClaudeSetting']({ agentId: 'claude-code', change: ttl })).toEqual({
      agentId: 'claude-code',
      change: ttl,
    })
    const bad = (change: unknown): void =>
      rejects(() => posix['agents.setClaudeSetting']({ agentId: 'claude-code', change }))
    const all = { setting: 'autoCompactWindow', model: null, value: 300000 }
    expect(posix['agents.setClaudeSetting']({ agentId: 'claude-code', change: all })).toEqual({
      agentId: 'claude-code',
      change: all,
    })
    bad({ setting: 'env', value: 'x' })
    bad({ setting: 'promptCacheTtl', value: '2h' })
    bad({ setting: 'autoCompactWindow', model: 'claude-sonnet-5-5', value: '200000' })
    bad({ setting: 'autoCompactWindow', value: 200000 })
    bad({ setting: 'autoCompactWindow', model: '', value: 200000 })
    rejects(() => posix['agents.setClaudeSetting']({ agentId: 'claude-code' }))
  })

  it('takes only a site Settings offers for a Codebuddy Code agent', () => {
    for (const site of ['international', 'china', 'automatic']) {
      expect(
        posix['agents.setCodebuddySite']({
          agentId: 'codebuddy~work',
          change: { site, x: 1 },
        }),
      ).toEqual({ agentId: 'codebuddy~work', change: { site } })
    }
    const bad = (change: unknown): void =>
      rejects(() => posix['agents.setCodebuddySite']({ agentId: 'codebuddy', change }))
    bad({ site: 'internal' })
    bad({ site: 'ioa' })
    bad({ site: 1 })
    bad({})
    rejects(() => posix['agents.setCodebuddySite']({ agentId: 'codebuddy' }))
    expect(posix['agents.codebuddySettings']({ agentId: 'codebuddy~work' })).toEqual({
      agentId: 'codebuddy~work',
    })
  })

  it('takes the tools a review window accepts with the digests it showed', () => {
    const accept = posix['market.acceptMcpTools']
    const digest = 'a'.repeat(64)
    const base = { serverId: 'manual:docs', names: ['search'] }
    expect(accept(base)).toEqual(base)
    const shown = [{ name: 'search', digest }]
    expect(accept({ ...base, shown })).toEqual({ ...base, shown })
    for (const wrong of [{}, [{ name: 'search' }], [{ name: 'search', digest: 'a' }], [null]]) {
      rejects(() => accept({ ...base, shown: wrong }))
    }
  })

  it('takes a terminal takeover for an agent or a known app alone', () => {
    expect(posix['market.mcpTerminalPlan']({ target: 'codex~work' })).toEqual({
      target: 'codex~work',
    })
    expect(posix['market.mcpTerminalOff']({ target: 'app:vscode' })).toEqual({
      target: 'app:vscode',
    })
    rejects(() => posix['market.mcpTerminalPlan']({ target: 'app:notepad' }))
    rejects(() => posix['market.mcpTerminalPlan']({ target: 'app:__proto__' }))
    rejects(() => posix['market.mcpTerminalPlan']({ agentId: 'codex' }))
  })

  it('checks the connection methods: servers Kettu keeps and logins of Connect', () => {
    expect(posix['market.connect']({ serverId: 'app.linear/linear' })).toEqual({
      serverId: 'app.linear/linear',
    })
    expect(posix['market.connect']({ serverId: 'app.linear/linear', openOnHost: true })).toEqual({
      serverId: 'app.linear/linear',
      openOnHost: true,
    })
    expect(posix['market.connect']({ serverId: 'app.linear/linear', openOnHost: false })).toEqual({
      serverId: 'app.linear/linear',
      openOnHost: false,
    })
    rejects(() => posix['market.connect']({ serverId: 'app.linear/linear', openOnHost: 'yes' }))
    rejects(() => posix['market.connect']({ serverId: 'app.linear/linear', openOnHost: 1 }))
    rejects(() => posix['market.connect']({ serverId: 'app.linear/linear', openOnHost: null }))
    expect(
      posix['market.disconnect']({ serverId: 'manual:0f8fad5b-d9cb-469f-a165-70867728950e' }),
    ).toEqual({ serverId: 'manual:0f8fad5b-d9cb-469f-a165-70867728950e' })
    rejects(() => posix['market.connect']({ serverId: 'no slash' }))
    rejects(() => posix['market.connect']({}))
    expect(
      posix['market.openConnect']({
        loginId: '0f8fad5b-d9cb-469f-a165-70867728950e',
        url: 'https://evil.example.com',
      }),
    ).toEqual({ loginId: '0f8fad5b-d9cb-469f-a165-70867728950e' })
    rejects(() => posix['market.openConnect']({ loginId: 'anything' }))
    rejects(() => posix['market.openConnect']({}))
    expect(
      posix['market.cancelConnect']({ loginId: '0f8fad5b-d9cb-469f-a165-70867728950e' }),
    ).toEqual({ loginId: '0f8fad5b-d9cb-469f-a165-70867728950e' })
    rejects(() => posix['market.cancelConnect']({ loginId: 'anything' }))
    expect(posix['market.connections'](undefined)).toBeUndefined()
    rejects(() => posix['market.connections']({ serverId: 'x' }))
  })

  it('checks a URL being added and the headers its sign-in is asked with', () => {
    const detect = posix['market.detectSignIn']
    const url = 'https://mcp.example.com/mcp'
    const headers = [{ name: 'X-Team', value: 'a' }]
    expect(detect({ url, headers })).toEqual({ url, headers })
    expect(detect({ url: 'http://localhost:8788/mcp', headers: [] })).toEqual({
      url: 'http://localhost:8788/mcp',
      headers: [],
    })
    rejects(() => detect({ url: 'file:///etc/passwd', headers: [] }))
    rejects(() => detect({ url: 'https://mcp.example.com/a b', headers: [] }))
    rejects(() => detect({ url }))
    rejects(() => detect({ url, headers: [{ name: 'X-Team', value: 'a\r\nHost: evil' }] }))
    rejects(() => detect({ url, headers: [{ name: 'Bad Name', value: 'a' }] }))
    rejects(() =>
      detect({
        url,
        headers: [
          { name: 'Authorization', value: 'a' },
          { name: 'authorization', value: 'b' },
        ],
      }),
    )
    const many = Array.from({ length: 65 }, (_, i) => ({ name: `X-${i}`, value: '' }))
    rejects(() => detect({ url, headers: many }))
  })

  it('checks which local skills are compared and synced', () => {
    const digest = 'a'.repeat(64)
    expect(posix['market.localSkillSources'](undefined)).toEqual({})
    expect(posix['market.localSkillSources']({ ids: ['local:a'] })).toEqual({ ids: ['local:a'] })
    rejects(() => posix['market.localSkillSources']({ ids: 'local:a' }))
    rejects(() => posix['market.localSkillSources']({ ids: [1] }))
    const items = [{ id: 'local:a' }, { id: 'local:b', confirmed: digest }]
    const sync = posix['market.syncLocalSkills']
    expect(sync({ items: items.map((item) => ({ ...item, path: '/etc' })) })).toEqual({ items })
    rejects(() => sync({ items: [] }))
    rejects(() => sync({ items: [{ id: 'local:a' }, { id: 'local:a' }] }))
    rejects(() => sync({ items: [{ id: 'local:a', confirmed: 'yes' }] }))
    rejects(() => sync({ items: Array.from({ length: 501 }, (_, n) => ({ id: `local:${n}` })) }))
  })

  it("checks the Marketplace's catalog refresh and search query", () => {
    expect(posix['market.catalog'](undefined)).toEqual({})
    expect(posix['market.catalog']({})).toEqual({})
    expect(posix['market.catalog']({ refresh: true, other: 1 })).toEqual({ refresh: true })
    rejects(() => posix['market.catalog']({ refresh: 'yes' }))
    expect(posix['market.search']({ query: '  github  ' })).toEqual({ query: 'github' })
    expect(posix['market.search']({ query: 'x'.repeat(100) })).toEqual({ query: 'x'.repeat(100) })
    rejects(() => posix['market.search']({ query: ' gh ' }))
    rejects(() => posix['market.search']({ query: 'x'.repeat(101) }))
    rejects(() => posix['market.search']({ query: 'git\nhub' }))
    rejects(() => posix['market.search']({ query: 42 }))
    rejects(() => posix['market.search']({}))
    expect(posix['market.keys'](undefined)).toBeUndefined()
    rejects(() => posix['market.keys']({ serverId: 'x' }))
  })

  it('validates no method that managed harness plugins, and takes only refresh to list them', () => {
    for (const method of REMOVED_PLUGIN_METHODS) expect(posix).not.toHaveProperty([method])
    expect(posix['market.ownPlugins']({ refresh: true, other: 1 })).toEqual({ refresh: true })
    expect(posix['market.ownPlugins'](undefined)).toEqual({})
  })

  it('checks where a plugin comes from, and what names an installed or inspected one', () => {
    const inspect = (source: unknown) => posix['plugins.inspect']({ source })
    expect(inspect({ kind: 'local', path: '/home/me/plugin' })).toEqual({
      source: { kind: 'local', path: '/home/me/plugin' },
    })
    expect(inspect({ kind: 'github', url: 'https://github.com/a/b/tree/main/x' })).toEqual({
      source: { kind: 'github', url: 'https://github.com/a/b/tree/main/x' },
    })
    expect(inspect({ kind: 'kettu', id: 'abcdefgh23', extra: 1 })).toEqual({
      source: { kind: 'kettu', id: 'abcdefgh23' },
    })
    rejects(() => inspect({ kind: 'local', path: 'relative/plugin' }))
    rejects(() => inspect({ kind: 'github', url: 'https://example.com/a/b' }))
    rejects(() => inspect({ kind: 'kettu', id: '../x' }))
    rejects(() => inspect({ kind: 'catalog', id: 'a/b:c' }))
    rejects(() => inspect('https://github.com/a/b'))
    const token = '00000000-0000-4000-8000-000000000000'
    expect(posix['plugins.install']({ token })).toEqual({ token })
    rejects(() => posix['plugins.install']({ token: '../x' }))
    rejects(() => posix['plugins.discard']({}))
    const pluginId = 'p0123456789ab'
    expect(posix['plugins.setEnabled']({ pluginId, enabled: false })).toEqual({
      pluginId,
      enabled: false,
    })
    rejects(() => posix['plugins.setEnabled']({ pluginId }))
    expect(posix['plugins.setEnabled']({ pluginId, enabled: true, acceptRecall: 'r-1' })).toEqual({
      pluginId,
      enabled: true,
      acceptRecall: 'r-1',
    })
    expect(posix['plugins.install']({ token, acceptRecall: 'r-1' })).toEqual({
      token,
      acceptRecall: 'r-1',
    })
    rejects(() => posix['plugins.install']({ token, acceptRecall: '' }))
    rejects(() => posix['plugins.setEnabled']({ pluginId, enabled: true, acceptRecall: true }))
    const activity = [{ kind: 'network', target: 'a.example.com', count: 1, firstAt: 1, lastAt: 2 }]
    const report = { pluginId, category: 'malicious', reason: 'It sent my keys away.' }
    expect(posix['plugins.report']({ ...report, activity })).toEqual({ ...report, activity })
    rejects(() => posix['plugins.report']({ ...report, category: 'spam' }))
    rejects(() => posix['plugins.report']({ ...report, reason: ' ' }))
    rejects(() => posix['plugins.report']({ ...report, activity: [{ kind: 'network' }] }))
    expect(posix['plugins.uninstall']({ pluginId, undoable: true })).toEqual({
      pluginId,
      undoable: true,
    })
    rejects(() => posix['plugins.uninstall']({ pluginId, undoable: 'yes' }))
    for (const method of [
      'plugins.uninstall',
      'plugins.restore',
      'plugins.activity',
      'plugins.clearActivity',
      'plugins.reload',
      'plugins.applyUpdate',
      'plugins.declineUpdate',
      'plugins.restoreUpdate',
      'plugins.rollBack',
      'plugins.logs',
      'plugins.clearLogs',
    ] as const) {
      expect(posix[method]({ pluginId })).toEqual({ pluginId })
      rejects(() => posix[method]({ pluginId: '../p0123456789ab' }))
      rejects(() => posix[method]({}))
    }
    expect(posix['plugins.checkUpdates'](undefined)).toEqual({})
    expect(posix['plugins.checkUpdates']({ pluginId })).toEqual({ pluginId })
    rejects(() => posix['plugins.checkUpdates']({ pluginId: 'x' }))
    expect(posix['plugins.resources']({ kind: 'roles' })).toEqual({ kind: 'roles' })
    rejects(() => posix['plugins.resources']({ kind: 'scripts' }))
    expect(posix['plugins.pendingProjectAdds'](undefined)).toBeUndefined()
    expect(posix['plugins.answerProjectAdd']({ requestId: 'req_1', allow: true })).toEqual({
      requestId: 'req_1',
      allow: true,
    })
    expect(posix['plugins.answerProjectAdd']({ requestId: 'req_2', allow: false })).toEqual({
      requestId: 'req_2',
      allow: false,
    })
    rejects(() => posix['plugins.answerProjectAdd']({ requestId: '', allow: true }))
    rejects(() => posix['plugins.answerProjectAdd']({ requestId: 'req_1' }))
    rejects(() => posix['plugins.answerProjectAdd']({ requestId: 'req_1', allow: 'yes' }))
  })

  it('checks which plugin view is opened and what an action sends', () => {
    const pluginId = 'p0123456789ab'
    expect(posix['plugins.viewData']({ pluginId, viewId: 'issues' })).toEqual({
      pluginId,
      viewId: 'issues',
      params: {},
    })
    expect(
      posix['plugins.viewData']({ pluginId, viewId: 'issue', params: { id: '3' } }).params,
    ).toEqual({ id: '3' })
    rejects(() => posix['plugins.viewData']({ pluginId, viewId: '../x' }))
    rejects(() => posix['plugins.viewData']({ pluginId: 'x', viewId: 'issues' }))
    rejects(() => posix['plugins.viewData']({ pluginId, viewId: 'issues', params: { id: 3 } }))
    const asked = {
      pluginId,
      viewId: 'issues',
      params: {},
      sessionId: 's1',
      projectPath: '/work/app',
      tables: { runs: { page: 2 } },
      known: ['ab12'],
    }
    expect(posix['plugins.viewData']({ ...asked, junk: 1 })).toEqual(asked)
    // The language of the app that asks; one Kettu does not speak is as if it were left out.
    const zh = { ...asked, locale: 'zh-CN' }
    expect(posix['plugins.viewData'](zh)).toEqual(zh)
    for (const locale of ['fr', '', 1, null, {}, 'zh-CN\n']) {
      expect(posix['plugins.viewData']({ ...asked, locale })).toEqual(asked)
    }
    rejects(() => posix['plugins.viewData']({ ...asked, projectPath: 'app' }))
    rejects(() => posix['plugins.viewData']({ ...asked, tables: { runs: { page: '2' } } }))
    rejects(() => posix['plugins.viewData']({ ...asked, known: [1] }))
    expect(
      posix['plugins.viewAction']({
        pluginId,
        viewId: 'label',
        action: 'save',
        row: 'r1',
        values: { on: true, note: 'x' },
        junk: 1,
      }),
    ).toEqual({
      pluginId,
      viewId: 'label',
      params: {},
      action: 'save',
      row: 'r1',
      values: { on: true, note: 'x' },
    })
    rejects(() => posix['plugins.viewAction']({ pluginId, viewId: 'label' }))
    rejects(() => posix['plugins.viewAction']({ pluginId, viewId: 'label', action: 'a b' }))
    rejects(() =>
      posix['plugins.viewAction']({ pluginId, viewId: 'label', action: 'save', values: { a: {} } }),
    )
    rejects(() =>
      posix['plugins.viewAction']({ pluginId, viewId: 'label', action: 'save', block: 'a b' }),
    )
  })

  it('checks which plugin action Search runs', () => {
    const pluginId = 'p0123456789ab'
    expect(posix['plugins.actionRun']({ pluginId, actionId: 'create', junk: 1 })).toEqual({
      pluginId,
      actionId: 'create',
    })
    rejects(() => posix['plugins.actionRun']({ pluginId }))
    rejects(() => posix['plugins.actionRun']({ pluginId, actionId: 'a b' }))
    rejects(() => posix['plugins.actionRun']({ pluginId: 'x', actionId: 'create' }))

    const run = (subject: unknown, more: Record<string, unknown> = {}) =>
      posix['plugins.slotRun']({ pluginId, entryId: 'sum', subject, ...more })
    expect(run({ kind: 'text', text: 'a', junk: 1 }, { sessionId: 's1', junk: 1 })).toEqual({
      pluginId,
      entryId: 'sum',
      subject: { kind: 'text', text: 'a' },
      sessionId: 's1',
    })
    // A name and password in a page's address are the user's own.
    const page = { kind: 'page', url: 'https://me:secret@example.com/a?b=1', title: 'A' }
    expect(run(page).subject).toEqual({ ...page, url: 'https://example.com/a?b=1' })
    for (const url of ['file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)', 'x', 7]) {
      rejects(() => run({ ...page, url }))
    }
    rejects(() => run({ kind: 'text', text: 'x'.repeat(150_001) }))
    rejects(() => run({ kind: 'artifact' }))
    rejects(() => run({ kind: 'terminal', id: 's1' }))
    rejects(() => run(null))
    rejects(() => run({ kind: 'text', text: 'a' }, { entryId: 'A b' }))
    rejects(() => run({ kind: 'text', text: 'a' }, { pluginId: 'x' }))
  })

  it('takes only what each entry of a plugin is clicked on', () => {
    const entry = { pluginId: 'p0123456789ab', entryId: 'sum' }
    const run = (subject: unknown) => posix['plugins.slotRun']({ ...entry, subject }).subject
    for (const subject of [
      { kind: 'draft', text: '' },
      { kind: 'draft', text: 'a', cut: true },
      { kind: 'draft', text: 'a', projectPath: '/home/me/notes' },
      { kind: 'session', id: 's1' },
      { kind: 'project', path: '/home/me/notes' },
      { kind: 'item' },
      { kind: 'item', id: 'tests' },
      { kind: 'result', id: 'r1' },
      { kind: 'window' },
    ]) {
      expect(run({ ...subject, junk: 1 })).toEqual(subject)
    }
    rejects(() => run({ kind: 'draft', text: 'x'.repeat(150_001) }))
    rejects(() => run({ kind: 'draft', text: 'a', projectPath: 'notes' }))
    rejects(() => run({ kind: 'draft' }))
    rejects(() => run({ kind: 'session' }))
    rejects(() => run({ kind: 'project', path: 'notes' }))
    rejects(() => run({ kind: 'item', id: 'x'.repeat(101) }))
    rejects(() => run({ kind: 'result' }))
  })

  it('checks what a view of a plugin is shown for', () => {
    const view = { pluginId: 'p0123456789ab', viewId: 'table' }
    const about = (given: unknown) => posix['plugins.viewData']({ ...view, about: given }).about
    for (const given of [
      { kind: 'card', entry: 'minutes' },
      { kind: 'file', entry: 'csv', projectPath: '/home/me/notes', path: 'a/b.csv' },
      { kind: 'file', entry: 'csv', projectPath: '/home/me/notes', path: 'b.csv', sessionId: 's1' },
      { kind: 'code', entry: 'csv', language: 'csv', code: 'a,b' },
      { kind: 'tool', entry: 'look', sessionId: 's1', callId: 'c1' },
    ]) {
      expect(about({ ...given, junk: 1 })).toEqual(given)
    }
    rejects(() => about({ kind: 'page', entry: 'csv' }))
    rejects(() => about({ kind: 'card' }))
    rejects(() => about({ kind: 'card', entry: 'A b' }))
    rejects(() => about({ kind: 'file', entry: 'csv', projectPath: 'notes', path: 'b.csv' }))
    const file = { kind: 'file', entry: 'csv', projectPath: '/home/me/notes' }
    rejects(() => about(file))
    rejects(() => about({ ...file, path: '/etc/passwd' }))
    const code = 'x'.repeat(200_001)
    rejects(() => about({ kind: 'code', entry: 'csv', language: 'csv', code }))
    rejects(() => about({ kind: 'tool', entry: 'look', sessionId: 's1' }))
  })

  it('checks what the entries of plugins are asked for', () => {
    const entry = { pluginId: 'p0123456789ab', entryId: 'sum' }
    const items = posix['plugins.slotItems']
    expect(items({ ...entry, sessionId: 's1', fresh: true, junk: 1 })).toEqual({
      ...entry,
      sessionId: 's1',
      fresh: true,
    })
    rejects(() => items({ ...entry, entryId: 'A b' }))
    rejects(() => items({ ...entry, fresh: 'yes' }))

    expect(posix['plugins.placed']({ slot: 'tray.widget', junk: 1 })).toEqual({
      slot: 'tray.widget',
    })
    rejects(() => posix['plugins.placed']({ slot: 'board.status' }))

    const search = posix['plugins.slotSearch']
    expect(search({ ...entry, query: 'a', junk: 1 })).toEqual({ ...entry, query: 'a' })
    rejects(() => search({ ...entry, query: 'x'.repeat(501) }))

    const save = posix['plugins.slotExport']
    const given = { ...entry, of: 'artifact', title: 'A', type: 'document', text: '# A' }
    expect(save({ ...given, junk: 1 })).toEqual(given)
    expect(save({ ...given, title: 'x'.repeat(400) }).title).toHaveLength(300)
    rejects(() => save({ ...given, of: 'file' }))
    rejects(() => save({ ...given, text: 7 }))
  })

  it('checks where a skill to add comes from', () => {
    expect(posix['market.skills'](undefined)).toEqual({})
    const add = (source: unknown) => posix['market.addSkill']({ source })
    expect(add({ kind: 'catalog', id: 'anthropics/skills:pdf' })).toEqual({
      source: { kind: 'catalog', id: 'anthropics/skills:pdf' },
    })
    expect(add({ kind: 'github', url: 'https://github.com/a/b/tree/main/x' })).toEqual({
      source: { kind: 'github', url: 'https://github.com/a/b/tree/main/x' },
    })
    expect(add({ kind: 'local', path: '/home/me/skill' })).toEqual({
      source: { kind: 'local', path: '/home/me/skill' },
    })
    expect(add({ kind: 'catalog', id: 'trailofbits/skills:semgrep' })).toEqual({
      source: { kind: 'catalog', id: 'trailofbits/skills:semgrep' },
    })
    rejects(() => add({ kind: 'catalog', id: 'anthropics/skills:../x' }))
    rejects(() => add({ kind: 'catalog', id: '../skills:pdf' }))
    rejects(() => add({ kind: 'catalog', id: 'pdf' }))
    expect(posix['market.skillRepository']({ id: 'openai/skills', refresh: true })).toEqual({
      id: 'openai/skills',
      refresh: true,
    })
    rejects(() => posix['market.skillRepository']({ id: 'openai/../skills' }))
    rejects(() => posix['market.skillRepository']({ id: 'openai' }))
    rejects(() => add({ kind: 'github', url: 'https://example.com/a/b' }))
    rejects(() => add({ kind: 'local', path: 'relative/skill' }))
    rejects(() => add({ kind: 'npm', id: 'x' }))
    rejects(() => add('anthropics/skills:pdf'))
    expect(add({ kind: 'kettu', id: 'abcdefgh23' })).toEqual({
      source: { kind: 'kettu', id: 'abcdefgh23' },
    })
    rejects(() => add({ kind: 'kettu', id: '../../x' }))
    rejects(() => add({ kind: 'kettu', id: 'ABCDEFGH23' }))
  })

  it('checks the Kettu Marketplace’s requests', () => {
    expect(posix['market.community'](undefined)).toEqual({})
    expect(
      posix['market.community']({ q: ' notes ', kind: 'skill', cursor: 'c1', refresh: true }),
    ).toEqual({ q: 'notes', kind: 'skill', cursor: 'c1', refresh: true })
    expect(posix['market.community']({ kind: 'theme' })).toEqual({ kind: 'theme' })
    expect(posix['market.community']({ kind: 'agent-plugin' })).toEqual({ kind: 'agent-plugin' })
    rejects(() => posix['market.community']({ kind: 'plugin' }))
    rejects(() => posix['market.community']({ kind: 'widget' }))
    expect(posix['plugins.templates'](undefined)).toBeUndefined()
    rejects(() => posix['plugins.templates']({ pluginId: 'acme' }))
    rejects(() => posix['market.community']({ q: 'a\nb' }))
    rejects(() => posix['market.community']({ q: 'x'.repeat(101) }))
    expect(posix['market.community']({ cursor: 'MTIuYWJjZGVmZ2gyMw' })).toEqual({
      cursor: 'MTIuYWJjZGVmZ2gyMw',
    })
    expect(posix['market.community']({ cursor: 'a+b/c=' })).toEqual({ cursor: 'a+b/c=' })
    for (const cursor of ['a?b', 'a&b=c', 'a#b', 'a%2F', 'a b', '..', '../x', 'x'.repeat(257)]) {
      rejects(() => posix['market.community']({ cursor }))
    }
    expect(posix['market.communityListing']({ id: 'abcdefgh23' })).toEqual({ id: 'abcdefgh23' })
    rejects(() => posix['market.communityListing']({ id: 'abc/../x' }))
    expect(posix['market.sharedListing']({ address: 's/8hQ2mK7xLpRt' })).toEqual({
      address: 's/8hQ2mK7xLpRt',
    })
    rejects(() => posix['market.sharedListing']({ address: '@alex/report?install=1' }))
    rejects(() => posix['market.sharedListing']({ address: '@alex/../me' }))
    expect(posix['market.communityNeeds']({ id: 'abcdefgh23' })).toEqual({ id: 'abcdefgh23' })
    rejects(() => posix['market.communityNeeds']({ id: 'abc/../x' }))
    expect(posix['market.communityInstalled']({ refresh: true })).toEqual({ refresh: true })
    expect(posix['market.reportCommunity']({ id: 'abcdefgh23', message: ' Broken. ' })).toEqual({
      id: 'abcdefgh23',
      message: 'Broken.',
    })
    rejects(() => posix['market.reportCommunity']({ id: 'abcdefgh23', message: '   ' }))
    rejects(() => posix['market.reportCommunity']({ id: 'abcdefgh23', message: 'x'.repeat(2001) }))
    expect(posix['market.connect']({ serverId: 'kettu:abcdefgh23' })).toEqual({
      serverId: 'kettu:abcdefgh23',
    })
    rejects(() => posix['market.connect']({ serverId: 'kettu:../x' }))
  })

  it('checks the requests that install an MCP bundle', () => {
    const token = '0b6e3f8a-2c1d-4e5f-9a8b-7c6d5e4f3a2b'
    expect(posix['market.bundlePrepare']({ id: 'abcdefgh23' })).toEqual({ id: 'abcdefgh23' })
    rejects(() => posix['market.bundlePrepare']({ id: '../x' }))
    expect(posix['market.bundleCommit']({ token, values: { dir: '/a', n_2: '3' } })).toEqual({
      token,
      values: { dir: '/a', n_2: '3' },
    })
    rejects(() => posix['market.bundleCommit']({ token: '../partial', values: {} }))
    rejects(() => posix['market.bundleCommit']({ token, values: [] }))
    rejects(() => posix['market.bundleCommit']({ token, values: { 'a.b': 'x' } }))
    rejects(() => posix['market.bundleCommit']({ token, values: { dir: 1 } }))
    rejects(() => posix['market.bundleCommit']({ token, values: { dir: 'a\0b' } }))
    rejects(() => posix['market.bundleCommit']({ token, values: { dir: 'x'.repeat(16_385) } }))
    const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, 'x']))
    rejects(() => posix['market.bundleCommit']({ token, values: many }))
    expect(posix['market.bundleCancel']({ token })).toEqual({ token })
    rejects(() => posix['market.bundleCancel']({ token: token.toUpperCase() }))
  })

  it('checks the listing ids, versions and changes of Marketplace › Published', () => {
    expect(posix['market.account'](undefined)).toBeUndefined()
    expect(posix['market.published']({})).toBeUndefined()
    expect(posix['market.setPublisher']({ handle: 'amigoer' })).toEqual({ handle: 'amigoer' })
    rejects(() => posix['market.setPublisher']({ handle: 'Amigoer' }))
    rejects(() => posix['market.setPublisher']({ handle: '-x' }))

    const id = 'abcdefgh23'
    expect(posix['market.deleteListing']({ id, extra: 1 })).toEqual({ id })
    rejects(() => posix['market.deleteListing']({ id: '../mine' }))
    rejects(() => posix['market.deleteListing']({ id: 'ABCDEFGH23' }))
    expect(posix['market.withdrawVersion']({ id, version: '1.0.0-beta.1' })).toEqual({
      id,
      version: '1.0.0-beta.1',
    })
    rejects(() => posix['market.withdrawVersion']({ id, version: '../1.0.0' }))
    rejects(() => posix['market.versionFiles']({ id, version: 'latest' }))

    const update = (change: unknown) => posix['market.updateListing']({ id, change })
    expect(update({ visibility: 'unlisted', other: 'x' })).toEqual({
      id,
      change: { visibility: 'unlisted' },
    })
    expect(update({ name: 'Changelog writer', description: 'One line.', about: '' })).toEqual({
      id,
      change: { name: 'Changelog writer', description: 'One line.', about: '' },
    })
    // The listing's own fields beyond its text: two categories at most, an SPDX license and an
    // https homepage, examples and screenshots by hash.
    expect(
      update({
        categories: ['development', 'documents'],
        license: 'MIT',
        homepage: 'https://example.com/pr',
        examples: ['Write the PR description'],
        screenshots: ['b'.repeat(64)],
      }).change,
    ).toEqual({
      categories: ['development', 'documents'],
      license: 'MIT',
      homepage: 'https://example.com/pr',
      examples: ['Write the PR description'],
      screenshots: ['b'.repeat(64)],
    })
    rejects(() => update({ categories: ['a', 'b', 'c'] }))
    rejects(() => update({ homepage: 'http://example.com' }))
    rejects(() => update({ license: 'not a license!' }))
    rejects(() => update({ screenshots: ['nope'] }))
    // One language's text, written at once: only the parts given, each within its limit.
    const text = (given: unknown, locale = 'zh-CN') =>
      posix['market.writeListingText']({ id, locale, text: given })
    expect(text({ description: '按改动写 PR 描述。', other: 1 })).toEqual({
      id,
      locale: 'zh-CN',
      text: { description: '按改动写 PR 描述。' },
    })
    expect(text({ confirm: true }).text).toEqual({ confirm: true })
    expect(text({ readme: null, examples: ['Write the PR'] }).text).toEqual({
      readme: null,
      examples: ['Write the PR'],
    })
    rejects(() => text({}))
    rejects(() => text({ confirm: false }))
    rejects(() => text({ examples: Array.from({ length: 7 }, () => 'x') }))
    rejects(() => text({ name: 'x' }, 'zh CN'))

    // A screenshot goes up as base64 of one of the image types, and comes back only from a
    // listing's own screenshot address.
    const upload = (given: Record<string, unknown>) =>
      posix['market.uploadScreenshot']({ id, type: 'image/png', data: 'iVBORw0KGgo=', ...given })
    expect(upload({})).toEqual({ id, type: 'image/png', data: 'iVBORw0KGgo=' })
    rejects(() => upload({ type: 'image/svg+xml' }))
    rejects(() => upload({ data: 'not base64!' }))
    rejects(() => upload({ data: 'A'.repeat(3_000_000) }))
    const sha = 'a'.repeat(64)
    const shot = (url: string) =>
      posix['market.screenshot']({ shot: { url, sha256: sha, type: 'image/webp' } })
    expect(shot(`/api/v1/marketplace/listings/${id}/screenshots/${sha}`).shot.sha256).toBe(sha)
    rejects(() => shot(`https://example.com/${sha}`))
    rejects(() => shot(`/api/v1/marketplace/listings/${id}/screenshots/../icon`))
    // So do a version's icon and preview image, in full or in the size a list names.
    const image = (rest: string) => shot(`/api/v1/marketplace/listings/${id}/versions/${rest}`)
    expect(image('1.0.0-rc.1/icon').shot.sha256).toBe(sha)
    expect(image('1.0.0/preview/card').shot.sha256).toBe(sha)
    rejects(() => image('../icon'))
    rejects(() => image('1.0.0/files/theme.json'))
    rejects(() => image('1.0.0/icon/../../2.0.0/files/a'))

    // A list may be asked for without its pictures, and the workflows' own texts a page at a time.
    expect(posix['market.community']({ textOnly: true })).toEqual({ textOnly: true })
    expect(posix['market.community']({ textOnly: false })).toEqual({})
    rejects(() => posix['market.community']({ textOnly: 1 }))
    const texts = (items: unknown) => posix['market.communityTexts']({ items })
    expect(texts([{ id, version: '1.0.0', other: 1 }])).toEqual({
      items: [{ id, version: '1.0.0' }],
    })
    rejects(() => texts([{ id, version: '../1' }]))
    rejects(() => texts(Array.from({ length: 51 }, () => ({ id, version: '1.0.0' }))))

    // A first publish's screenshots: the folder's by path and new ones by their bytes, in order.
    const first = (screenshots: unknown) =>
      posix['market.publishFolder']({ path: '/tmp/a', listing: { screenshots } }).listing
        ?.screenshots
    const added = { type: 'image/png', data: 'iVBORw0KGgo=' }
    expect(first([{ path: 'a/b.png' }, { ...added, other: 1 }])).toEqual([
      { path: 'a/b.png' },
      added,
    ])
    expect(first([])).toEqual([])
    rejects(() => first('a.png'))
    rejects(() => first(['a.png']))
    rejects(() => first([{ path: '' }]))
    rejects(() => first([{ ...added, type: 'image/svg+xml' }]))
    rejects(() => first([{ ...added, data: 'not base64!' }]))
    rejects(() => first([{ ...added, data: 'A'.repeat(3_000_000) }]))
    rejects(() => first(Array.from({ length: 9 }, () => added)))

    // The publish page's edits, kept with the folder's draft.
    const edits = {
      language: 'en',
      name: 'PR description',
      description: 'Writes PR descriptions.',
      locales: {},
      about: null,
      categories: ['development'],
      notes: null,
      visibility: 'link',
      updatedAt: 1,
    }
    const save = (given: Record<string, unknown>) =>
      posix['market.saveDraftEdits']({
        path: '/home/me/skill',
        listingId: null,
        manifest: { slug: 'pr', name: 'pr', kind: 'skill', description: 'PR.', version: '1.0.0' },
        edits,
        ...given,
      })
    expect(save({})).toMatchObject({ path: '/home/me/skill', listingId: null, edits })
    rejects(() => save({ path: 'relative' }))
    rejects(() => save({ edits: { name: 'no language' } }))
    rejects(() => save({ manifest: { slug: 'pr', name: 'pr', kind: 'nope', version: '1.0.0' } }))
    rejects(() => save({ listingId: '../x' }))

    // Anyone with the link is its own value; unlisted stays a listing its publisher took out.
    expect(update({ visibility: 'link' })).toEqual({ id, change: { visibility: 'link' } })
    rejects(() => update({}))
    rejects(() => update({ visibility: 'everyone' }))
    rejects(() => update({ name: '' }))
    rejects(() => update({ name: 'Two\nlines' }))
    rejects(() => update({ description: 'x'.repeat(121) }))
    // A changed line has to fit the one-line limit, counted in characters.
    // The limit is a width: 60 Latin letters, or 30 CJK characters or emoji.
    expect(update({ description: '\u{1F600}'.repeat(30) })).toMatchObject({
      change: { description: '\u{1F600}'.repeat(30) },
    })
    expect(update({ description: 'x'.repeat(60) })).toMatchObject({
      change: { description: 'x'.repeat(60) },
    })
    rejects(() => update({ description: 'x'.repeat(61) }))
    rejects(() => update({ description: '写'.repeat(31) }))
    rejects(() => update({ description: '\u{1F600}'.repeat(31) }))
    rejects(() => update({ about: 'x'.repeat(4001) }))
    expect(update({ category: null, locales: { 'zh-CN': { name: '日志', x: 1 } } })).toEqual({
      id,
      change: { category: null, locales: { 'zh-CN': { name: '日志' } } },
    })
    rejects(() => update({ category: 'Not a slug' }))
    rejects(() => update({ locales: { '../en': { name: 'x' } } }))
  })

  it('takes only an absolute folder and a publish card’s own answers to publish from a folder', () => {
    expect(posix['market.checkFolder']({ path: '/home/me/skill' })).toEqual({
      path: '/home/me/skill',
    })
    expect(windows['market.checkFolder']({ path: 'C:\\skills\\x', draftId: 'd1' })).toEqual({
      path: 'C:\\skills\\x',
      draftId: 'd1',
    })
    rejects(() => posix['market.checkFolder']({ path: 'skills/x' }))
    rejects(() => posix['market.checkFolder']({ path: '/a\0b' }))
    const publish = (params: Record<string, unknown>) =>
      posix['market.publishFolder']({ path: '/home/me/skill', ...params })
    expect(publish({ visibility: 'private', notes: 'Fixes', handle: 'me', extra: 1 })).toEqual({
      path: '/home/me/skill',
      visibility: 'private',
      notes: 'Fixes',
      handle: 'me',
    })
    const text = { name: 'Changelog writer', description: 'Writes your changelog.', about: 'More.' }
    expect(publish({ listing: { ...text, other: 1 } })).toEqual({
      path: '/home/me/skill',
      listing: text,
    })
    expect(publish({ listing: { about: '' } })).toEqual({
      path: '/home/me/skill',
      listing: { about: '' },
    })
    // The one line is held to the shorter limit, counted in characters.
    expect(publish({ listing: { description: '\u{1F600}'.repeat(30) } })).toMatchObject({
      listing: { description: '\u{1F600}'.repeat(30) },
    })
    rejects(() => publish({ listing: { description: 'x'.repeat(61) } }))
    rejects(() => publish({ listing: { description: '\u{1F600}'.repeat(31) } }))
    rejects(() => publish({ listing: { name: '写'.repeat(31) } }))
    rejects(() => publish({ listing: { description: '  ' } }))
    rejects(() => publish({ listing: { name: 'Two\nlines' } }))
    rejects(() => publish({ listing: { name: 'x'.repeat(81) } }))
    rejects(() => publish({ listing: { about: 'x'.repeat(4001) } }))
    rejects(() => publish({ listing: 'name' }))
    // Other languages and the category, as the service takes them.
    expect(
      publish({
        listing: {
          category: 'development',
          locales: { 'zh-CN': { name: '日志', description: '写日志。' }, ja: {} },
        },
      }),
    ).toEqual({
      path: '/home/me/skill',
      listing: {
        category: 'development',
        locales: { 'zh-CN': { name: '日志', description: '写日志。' } },
      },
    })
    rejects(() => publish({ listing: { category: '-dev' } }))
    rejects(() => publish({ listing: { locales: { 'en us': { name: 'x' } } } }))
    rejects(() => publish({ listing: { locales: { en: { description: 'x'.repeat(61) } } } }))
    rejects(() => publish({ listing: { locales: { en: { name: 'a\nb' } } } }))
    rejects(() =>
      publish({
        listing: {
          locales: Object.fromEntries(
            Array.from({ length: 13 }, (_, i) => [`x${'abcdefghijklm'[i]}`, { name: 'x' }]),
          ),
        },
      }),
    )
    expect(publish({ visibility: 'link' })).toMatchObject({ visibility: 'link' })
    rejects(() => publish({ visibility: 'unlisted' }))
    rejects(() => publish({ notes: 'x'.repeat(4001) }))
    rejects(() => publish({ handle: 'Not A Handle' }))
    rejects(() => posix['market.publishFolder']({ path: 'relative' }))

    // The publish page answers an agent's card with the listing's text.
    expect(
      posix['market.answerPublish']({
        sessionId: 's1',
        entryId: 'e1',
        decision: 'confirm',
        listing: { name: 'Changelog', locales: { en: { description: 'Writes it.' } } },
      }),
    ).toEqual({
      sessionId: 's1',
      entryId: 'e1',
      decision: 'confirm',
      listing: { name: 'Changelog', locales: { en: { description: 'Writes it.' } } },
    })
    rejects(() =>
      posix['market.answerPublish']({
        sessionId: 's1',
        entryId: 'e1',
        decision: 'confirm',
        listing: { description: 'x'.repeat(61) },
      }),
    )

    // A lightweight model writes the listing's text from an absolute folder only.
    const write = (params: Record<string, unknown>) =>
      posix['market.writeListing']({
        path: '/home/me/skill',
        name: 'pr',
        description: 'PR.',
        ...params,
      })
    expect(write({ task: 'category', categories: ['development'] })).toEqual({
      task: 'category',
      path: '/home/me/skill',
      name: 'pr',
      description: 'PR.',
      categories: ['development'],
    })
    expect(write({ task: 'readme', language: 'zh-CN' })).toEqual({
      task: 'readme',
      path: '/home/me/skill',
      name: 'pr',
      description: 'PR.',
      language: 'zh-CN',
    })
    rejects(() => write({ task: 'readme', language: 'zh CN' }))
    rejects(() => write({ task: 'category', categories: 'development' }))
    rejects(() => write({ task: 'category', categories: [] }))
    rejects(() => write({ task: 'category', categories: ['A B'] }))
    // Translating is the Marketplace's; a request to translate is no task here.
    rejects(() => write({ task: 'prepare', original: 'en', languages: ['zh-CN'], categories: [] }))
    rejects(() => write({ task: 'shell', language: 'en' }))
    rejects(() =>
      posix['market.writeListing']({
        task: 'readme',
        path: 'rel',
        name: 'n',
        description: 'd',
        language: 'en',
      }),
    )

    // Smart inspect, GitHub theme install, and staging publish validators.
    expect(posix['market.inspectGithub']({ url: 'acme/repo' })).toEqual({ url: 'acme/repo' })
    rejects(() => posix['market.inspectGithub']({ url: '' }))
    rejects(() => posix['market.inspectGithub']({ url: 'acme/repo\0x' }))
    expect(posix['market.inspectLocal']({ path: '/home/me/ext' })).toEqual({ path: '/home/me/ext' })
    rejects(() => posix['market.inspectLocal']({ path: 'relative/ext' }))
    expect(posix['market.installGithubTheme']({ url: 'acme/theme', use: false })).toEqual({
      url: 'acme/theme',
      use: false,
    })
    rejects(() => posix['market.installGithubTheme']({ url: 'acme/theme', use: 'yes' }))
    expect(posix['market.installLocalTheme']({ path: '/home/me/theme.json', use: true })).toEqual({
      path: '/home/me/theme.json',
      use: true,
    })
    expect(posix['market.localThemes'](undefined)).toBeUndefined()
    expect(
      posix['market.checkGithubPublish']({ url: 'acme/repo', subpath: 'themes/nordic' }),
    ).toEqual({
      url: 'acme/repo',
      subpath: 'themes/nordic',
    })
    rejects(() => posix['market.checkGithubPublish']({ url: 'acme/repo', subpath: '../escape' }))
    rejects(() => posix['market.checkGithubPublish']({ url: 'acme/repo', subpath: '/abs' }))
    const commit = 'a'.repeat(40)
    expect(posix['market.checkGithubPublish']({ url: 'acme/repo', commit })).toEqual({
      url: 'acme/repo',
      commit,
    })
    rejects(() => posix['market.checkGithubPublish']({ url: 'acme/repo', commit: 'main' }))
    expect(posix['market.checkZipPublish']({ fileName: 'theme.zip', dataBase64: 'UEs=' })).toEqual({
      fileName: 'theme.zip',
      dataBase64: 'UEs=',
    })
    rejects(() => posix['market.checkZipPublish']({ fileName: '../bad.zip', dataBase64: 'UEs=' }))
    expect(posix['market.discardPublishStaging']({ path: '/tmp/staged' })).toEqual({
      path: '/tmp/staged',
    })
    rejects(() => posix['market.discardPublishStaging']({ path: 'relative' }))
  })

  it('validates provider actions without accepting unrelated credentials', () => {
    const base = { agentId: 'opencode', providerId: 'deepseek' }
    expect(posix['agents.providerAction']({ ...base, action: 'set-key', key: 'secret' })).toEqual({
      ...base,
      action: 'set-key',
      key: 'secret',
    })
    expect(
      posix['agents.providerAction']({ ...base, action: 'activate', credentialId: 'one' }),
    ).toEqual({
      ...base,
      action: 'activate',
      credentialId: 'one',
    })
    rejects(() => posix['agents.providerAction']({ ...base, action: 'delete' }))
    rejects(() => posix['agents.providerAction']({ ...base, action: 'set-key' }))
    rejects(() => posix['agents.providerAction']({ ...base, action: 'activate' }))
    rejects(() =>
      posix['agents.providerAction']({
        ...base,
        action: 'logout',
        credentialId: 'one',
        key: 'secret',
      }),
    )
    rejects(() =>
      posix['agents.providerAction']({
        ...base,
        providerId: '../other',
        action: 'logout',
        credentialId: 'one',
      }),
    )
  })

  it('takes one answer to a request: an option with a note, answers or form values', () => {
    const respond = posix['permissions.respond']
    const base = { sessionId: 's', requestId: 'r' }
    expect(respond({ ...base, optionId: 'reject', note: 'Shorter' })).toEqual({
      ...base,
      optionId: 'reject',
      note: 'Shorter',
    })
    expect(respond({ ...base, optionId: 'allow-once' })).toEqual({
      ...base,
      optionId: 'allow-once',
    })
    const values = { team: 'eng', count: 2, notify: false, tags: ['a', 'b'] }
    expect(respond({ ...base, values })).toEqual({ ...base, values })
    // A key JSON gives an object as its own stays one, never its prototype.
    const parsed = respond({ ...base, values: JSON.parse('{"__proto__": "x"}') }) as {
      values: Record<string, unknown>
    }
    expect(Object.getPrototypeOf(parsed.values)).toBe(Object.prototype)
    expect(Object.hasOwn(parsed.values, '__proto__')).toBe(true)
    rejects(() => respond(base))
    rejects(() => respond({ ...base, optionId: 'a', values }))
    rejects(() => respond({ ...base, answers: [], values }))
    rejects(() => respond({ ...base, values, note: 'x' }))
    rejects(() => respond({ ...base, optionId: 'a', note: 'x'.repeat(4001) }))
    rejects(() => respond({ ...base, optionId: 'a', note: 1 }))
    rejects(() => respond({ ...base, values: ['eng'] }))
    rejects(() => respond({ ...base, values: { '': 'x' } }))
    rejects(() => respond({ ...base, values: { ['k'.repeat(201)]: 'x' } }))
    rejects(() => respond({ ...base, values: { a: 'x'.repeat(10_001) } }))
    rejects(() => respond({ ...base, values: { a: Number.NaN } }))
    rejects(() => respond({ ...base, values: { a: null } }))
    rejects(() => respond({ ...base, values: { a: { b: 1 } } }))
    rejects(() => respond({ ...base, values: { a: [1] } }))
    rejects(() => respond({ ...base, values: { a: ['x'.repeat(1001)] } }))
    rejects(() => respond({ ...base, values: { a: Array.from({ length: 101 }, () => 'x') } }))
    rejects(() =>
      respond({
        ...base,
        values: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`k${i}`, 'x'])),
      }),
    )
  })

  it('wants absolute paths by the platform rules', () => {
    expect(posix['projects.add']({ path: '/Users/me/app' })).toEqual({ path: '/Users/me/app' })
    rejects(() => posix['projects.add']({ path: 'app' }))
    rejects(() => posix['projects.add']({ path: 'C:\\app' }))
    rejects(() => posix['projects.add']({ path: '/app\0/x' }))
    expect(windows['projects.add']({ path: 'C:\\app' })).toEqual({ path: 'C:\\app' })
    expect(windows['projects.add']({ path: '\\\\server\\share\\app' })).toMatchObject({})
    rejects(() => windows['projects.add']({ path: '\\app' }))
    rejects(() => windows['sessions.create']({ agentId: 'codex', projectPath: 'app' }))
  })

  it('takes nothing to list the drives, which the host finds alone', () => {
    expect(windows['paths.drives'](undefined)).toBeUndefined()
    expect(windows['paths.drives']({})).toBeUndefined()
    rejects(() => windows['paths.drives']({ path: 'C:\\' }))
    rejects(() => windows['paths.drives']({ letters: ['C', 'D'] }))
    expect(posix['paths.places'](undefined)).toBeUndefined()
    rejects(() => posix['paths.places']({ path: '/mnt/data' }))
  })

  it('validates paths.mkdir parent path and single folder name on POSIX and Windows', () => {
    expect(posix['paths.mkdir']({ parent: '/Users/me', name: 'new-app' })).toEqual({
      parent: '/Users/me',
      name: 'new-app',
    })
    expect(posix['paths.mkdir']({ parent: '~', name: 'notes' })).toEqual({
      parent: '~',
      name: 'notes',
    })
    rejects(() => posix['paths.mkdir']({ parent: 'relative', name: 'app' }))
    rejects(() => posix['paths.mkdir']({ parent: '/Users/me\0', name: 'app' }))
    rejects(() => posix['paths.mkdir']({ parent: '/Users/me', name: '' }))
    rejects(() => posix['paths.mkdir']({ parent: '/Users/me', name: '   ' }))
    rejects(() => posix['paths.mkdir']({ parent: '/Users/me', name: '.' }))
    rejects(() => posix['paths.mkdir']({ parent: '/Users/me', name: '..' }))
    rejects(() => posix['paths.mkdir']({ parent: '/Users/me', name: 'a/b' }))
    rejects(() => posix['paths.mkdir']({ parent: '/Users/me', name: 'a\\b' }))
    rejects(() => posix['paths.mkdir']({ parent: '/Users/me', name: 'bad\0name' }))

    expect(windows['paths.mkdir']({ parent: 'C:\\Users\\me', name: 'new-app' })).toEqual({
      parent: 'C:\\Users\\me',
      name: 'new-app',
    })
    rejects(() => windows['paths.mkdir']({ parent: '/posix', name: 'app' }))
    rejects(() => windows['paths.mkdir']({ parent: 'C:\\Users\\me', name: 'CON' }))
    rejects(() => windows['paths.mkdir']({ parent: 'C:\\Users\\me', name: 'bad:name' }))
    rejects(() => windows['paths.mkdir']({ parent: 'C:\\Users\\me', name: 'trailing.' }))

    const linux = createValidators('linux')
    expect(linux['paths.mkdir']({ parent: '/home/me', name: '\u6f22'.repeat(85) })).toEqual({
      parent: '/home/me',
      name: '\u6f22'.repeat(85),
    })
    rejects(() => linux['paths.mkdir']({ parent: '/home/me', name: '\u6f22'.repeat(86) }))
    expect(posix['paths.mkdir']({ parent: '/Users/me', name: '\u6f22'.repeat(200) })).toEqual({
      parent: '/Users/me',
      name: '\u6f22'.repeat(200),
    })
    expect(windows['paths.mkdir']({ parent: 'C:\\Users\\me', name: '\u6f22'.repeat(200) })).toEqual(
      {
        parent: 'C:\\Users\\me',
        name: '\u6f22'.repeat(200),
      },
    )
  })

  it('requires an absolute project path to archive or unarchive a project', () => {
    for (const method of ['projects.archive', 'projects.unarchive'] as const) {
      expect(posix[method]({ path: '/Users/me/app' })).toEqual({ path: '/Users/me/app' })
      rejects(() => posix[method]({ path: 'relative' }))
      rejects(() => posix[method]({ path: '/app\0/x' }))
      rejects(() => posix[method]({ path: 'C:\\app' }))
      expect(windows[method]({ path: 'C:\\app' })).toEqual({ path: 'C:\\app' })
      rejects(() => windows[method]({ path: '/posix' }))
    }
  })

  it('requires an absolute project path and an explicit boolean for pinning', () => {
    const pin = posix['projects.pin']
    expect(pin({ path: '/repo', pinned: false })).toEqual({ path: '/repo', pinned: false })
    expect(pin({ path: '/repo', pinned: true, scope: 'global' })).toEqual({
      path: '/repo',
      pinned: true,
      scope: 'global',
    })
    expect(pin({ path: '/repo', pinned: true, scope: 'sidebar' })).toEqual({
      path: '/repo',
      pinned: true,
      scope: 'sidebar',
    })
    rejects(() => pin({ path: '/repo', pinned: true, scope: 'project' }))
    rejects(() => pin({ path: '/repo', pinned: true, scope: 'invalid' }))
    rejects(() => pin({ path: 'repo', pinned: true }))
    rejects(() => pin({ path: '/repo', pinned: 'true' }))
    rejects(() => pin({ path: '/repo' }))
    expect(pin({ path: null, pinned: true, scope: 'sidebar' })).toEqual({
      path: null,
      pinned: true,
      scope: 'sidebar',
    })
    rejects(() => pin({ pinned: true }))
    rejects(() => pin({ path: null, pinned: 1 }))

    const pinGroup = posix['projects.pinGroup']
    expect(pinGroup({ id: 'grp-1', pinned: true })).toEqual({ id: 'grp-1', pinned: true })
    expect(pinGroup({ id: 'grp-1', pinned: true, pinnedAt: 12345 })).toEqual({
      id: 'grp-1',
      pinned: true,
      pinnedAt: 12345,
    })
    rejects(() => pinGroup({ id: 'bad id', pinned: true }))
    rejects(() => pinGroup({ id: 'grp-1', pinned: 'yes' }))
    rejects(() => pinGroup({ id: 'grp-1', pinned: true, pinnedAt: -1 }))
    rejects(() => pinGroup({ id: 'grp-1', pinned: true, pinnedAt: '12345' }))
  })

  it('requires absolute project paths, or null for the end, to move a project', () => {
    const move = posix['projects.move']
    expect(move({ path: '/a', before: '/b' })).toEqual({ path: '/a', before: '/b' })
    expect(move({ path: '/a', before: null })).toEqual({ path: '/a', before: null })
    rejects(() => move({ path: 'a', before: null }))
    rejects(() => move({ path: '/a', before: 'b' }))
    rejects(() => move({ path: '/a' }))
    rejects(() => move({ path: null, before: '/b' }))
    rejects(() => windows['projects.move']({ path: '/a', before: null }))
  })

  it('validates pinned project order keys for local projects, No project, and remote hosts', () => {
    const setPinnedOrder = posix['projects.setPinnedOrder']
    const remoteHost = '0123456789abcdef0123456789abcdef'
    expect(setPinnedOrder({ order: [] })).toEqual({ order: [] })
    expect(
      setPinnedOrder({
        order: [
          '/b',
          'no-project',
          `kettu-host:${remoteHost}:/srv/app`,
          `no-project:${remoteHost}`,
          '/b',
        ],
      }),
    ).toEqual({
      order: ['/b', 'no-project', `kettu-host:${remoteHost}:/srv/app`, `no-project:${remoteHost}`],
    })
    expect(
      setPinnedOrder({
        order: ['project-group:grp-1', `project-group:${remoteHost}:grp-2`, '/b'],
      }),
    ).toEqual({
      order: ['project-group:grp-1', `project-group:${remoteHost}:grp-2`, '/b'],
    })
    expect(
      posix['projects.setPinnedProjectSort']({ sort: 'activity', order: ['/b', 'no-project'] }),
    ).toEqual({ sort: 'activity', order: ['/b', 'no-project'] })
    expect(posix['projects.setPinnedProjectSort']({ sort: 'name' })).toEqual({ sort: 'name' })
    rejects(() => posix['projects.setPinnedProjectSort']({ sort: 'pin' }))
    rejects(() => posix['projects.setPinnedProjectSort']({ sort: 'manual' }))
    expect(
      posix['projects.setPinnedBotOrder']({ order: ['bot-a', 'bot-group::g1', 'bot-a'] }),
    ).toEqual({ order: ['bot-a', 'bot-group::g1'] })
    rejects(() => posix['projects.setPinnedBotOrder']({ order: [''] }))
    rejects(() => posix['projects.setPinnedBotOrder']({ order: ['a\0b'] }))
    expect(
      windows['projects.setPinnedOrder']({
        order: ['C:\\Work\\App', 'no-project', `kettu-host:${remoteHost}:/srv/app`],
      }),
    ).toEqual({
      order: ['C:\\Work\\App', 'no-project', `kettu-host:${remoteHost}:/srv/app`],
    })
    rejects(() => setPinnedOrder({ order: 'not-an-array' }))
    rejects(() => setPinnedOrder({ order: ['relative/path'] }))
    rejects(() => setPinnedOrder({ order: [''] }))
    rejects(() => setPinnedOrder({ order: ['/a\0/b'] }))
    rejects(() => setPinnedOrder({ order: [`kettu-host:${remoteHost}:`] }))
    rejects(() => setPinnedOrder({ order: ['no-project:not-hex'] }))
    rejects(() => windows['projects.setPinnedOrder']({ order: ['/posix-path'] }))
  })

  it('validates session sort mode and custom order lists for project, No project, and Pinned groups', () => {
    const setSort = posix['projects.setSessionSort']
    expect(setSort({ path: '/repo', sort: 'created' })).toEqual({ path: '/repo', sort: 'created' })
    expect(setSort({ path: '/repo', sort: 'custom', order: ['s2', 's1', 's2'] })).toEqual({
      path: '/repo',
      sort: 'custom',
      order: ['s2', 's1'],
    })
    expect(setSort({ path: null, sort: 'name' })).toEqual({ path: null, sort: 'name' })
    expect(setSort({ pinned: true, sort: 'pin' })).toEqual({ pinned: true, sort: 'pin' })
    expect(setSort({ pinned: true, sort: 'custom', order: ['p1', 'p2'] })).toEqual({
      pinned: true,
      sort: 'custom',
      order: ['p1', 'p2'],
    })
    rejects(() => setSort({ path: '/repo', sort: 'pin' }))
    rejects(() => setSort({ path: null, sort: 'pin' }))
    rejects(() => setSort({ pinned: true, path: '/repo', sort: 'custom' }))
    rejects(() => setSort({ path: 'relative', sort: 'activity' }))
    rejects(() => setSort({ path: '/repo', sort: 'invalid' }))
    rejects(() => setSort({ path: '/repo', sort: 'custom', order: [''] }))
    rejects(() => setSort({ path: '/repo', sort: 'custom', order: 's1' }))
    rejects(() => windows['projects.setSessionSort']({ path: '/repo', sort: 'activity' }))
  })

  it('validates display names and source folder lists when updating a project', () => {
    const update = posix['projects.update']
    expect(update({ path: '/a', name: 'My App', folders: ['/a', '/b'] })).toEqual({
      path: '/a',
      name: 'My App',
      folders: ['/a', '/b'],
    })
    expect(update({ path: '/a', name: null })).toEqual({ path: '/a', name: null })
    expect(update({ path: '/a', name: '' })).toEqual({ path: '/a', name: '' })
    expect(update({ path: '/a', icon: null })).toEqual({ path: '/a', icon: null })
    expect(
      update({ path: '/a', icon: { kind: 'icon', value: 'terminal', color: 'blue' } }),
    ).toEqual({
      path: '/a',
      icon: { kind: 'icon', value: 'terminal', color: 'blue' },
    })
    expect(update({ path: '/a', icon: { kind: 'icon', value: 'code' } })).toEqual({
      path: '/a',
      icon: { kind: 'icon', value: 'code' },
    })
    expect(update({ path: '/a', icon: { kind: 'emoji', value: ' 🚀 ' } })).toEqual({
      path: '/a',
      icon: { kind: 'emoji', value: '🚀' },
    })
    expect(update({ path: '/a', icon: { kind: 'image', value: '0123456789abcdef.png' } })).toEqual({
      path: '/a',
      icon: { kind: 'image', value: '0123456789abcdef.png' },
    })
    expect(
      update({
        path: '/a',
        icon: { kind: 'image', value: '', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
      }),
    ).toEqual({
      path: '/a',
      icon: { kind: 'image', value: '', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
    })
    expect(windows['projects.update']({ path: 'C:\\a', folders: ['C:\\a', 'D:\\b'] })).toEqual({
      path: 'C:\\a',
      folders: ['C:\\a', 'D:\\b'],
    })
    rejects(() => update({ path: 'relative', name: 'x' }))
    rejects(() => update({ path: '/a', name: 123 }))
    rejects(() => update({ path: '/a', name: 'a\0b' }))
    rejects(() => update({ path: '/a', name: 'x'.repeat(201) }))
    rejects(() => update({ path: '/a', icon: 'rocket' }))
    rejects(() => update({ path: '/a', icon: { kind: 'icon', value: 'not-supported' } }))
    rejects(() => update({ path: '/a', icon: { kind: 'icon', value: 'code', color: '#ff0000' } }))
    rejects(() => update({ path: '/a', icon: { kind: 'emoji', value: 'abc' } }))
    rejects(() => update({ path: '/a', icon: { kind: 'emoji', value: '🚀🔥' } }))
    rejects(() => update({ path: '/a', icon: { kind: 'emoji', value: '🚀', color: 'red' } }))
    rejects(() => update({ path: '/a', icon: { kind: 'image', value: '../escape.png' } }))
    rejects(() => update({ path: '/a', icon: { kind: 'image', value: '' } }))
    rejects(() =>
      update({
        path: '/a',
        icon: { kind: 'image', value: '0123456789abcdef.png', color: 'blue' },
      }),
    )
    rejects(() =>
      update({
        path: '/a',
        icon: { kind: 'image', value: '', dataUrl: 'data:text/html;base64,PHNjcmlwdD4=' },
      }),
    )
    rejects(() => update({ path: '/a', folders: [] }))
    rejects(() => update({ path: '/a', folders: 'not-an-array' }))
    rejects(() => update({ path: '/a', folders: ['/a', 'relative'] }))
    rejects(() => update({ path: '/a', folders: ['/a', '/b\0c'] }))
    rejects(() => update({ path: '/a', folders: ['/a', ''] }))
    rejects(() => update({ path: '/a', folders: Array.from({ length: 51 }, (_, i) => `/f/${i}`) }))
    rejects(() => windows['projects.update']({ path: 'C:\\a', folders: ['/posix'] }))

    expect(update({ path: '/a', ignoreRepositories: ['packages/web', './api/', 'a\\b'] })).toEqual({
      path: '/a',
      ignoreRepositories: ['packages/web', 'api', 'a/b'],
    })
    expect(update({ path: '/a', ignoreRepositories: [] })).toEqual({
      path: '/a',
      ignoreRepositories: [],
    })
    rejects(() => update({ path: '/a', ignoreRepositories: 'api' }))
    rejects(() => update({ path: '/a', ignoreRepositories: [''] }))
    rejects(() => update({ path: '/a', ignoreRepositories: ['/abs'] }))
    rejects(() => update({ path: '/a', ignoreRepositories: ['../outside'] }))

    expect(
      update({
        path: '/a',
        scripts: [
          { id: 'dev', name: '  Dev  ', command: 'pnpm dev', icon: 'rocket' },
          { id: 'test', name: 'Test', command: 'pnpm test' },
        ],
      }),
    ).toEqual({
      path: '/a',
      scripts: [
        { id: 'dev', name: 'Dev', command: 'pnpm dev', icon: 'rocket' },
        { id: 'test', name: 'Test', command: 'pnpm test' },
      ],
    })
    expect(update({ path: '/a', scripts: [] })).toEqual({ path: '/a', scripts: [] })
    expect(update({ path: '/a', groupId: 'grp-1' })).toEqual({ path: '/a', groupId: 'grp-1' })
    expect(update({ path: '/a', groupId: null })).toEqual({ path: '/a', groupId: null })
    rejects(() => update({ path: '/a', groupId: '' }))
    rejects(() => update({ path: '/a', groupId: 'bad id' }))
    rejects(() => update({ path: '/a', groupId: 123 }))

    expect(posix['projects.move']({ path: '/a', before: '/b', groupId: 'grp-1' })).toEqual({
      path: '/a',
      before: '/b',
      groupId: 'grp-1',
    })
    expect(posix['projects.move']({ path: '/a', before: null, groupId: null })).toEqual({
      path: '/a',
      before: null,
      groupId: null,
    })
    rejects(() => posix['projects.move']({ path: '/a', before: null, groupId: '' }))
    rejects(() => posix['projects.move']({ path: '/a', before: null, groupId: 'bad id' }))

    expect(posix['projects.groups'](undefined)).toBeUndefined()
    expect(posix['projects.createGroup']({ name: '  AI Tools  ', extra: 1 })).toEqual({
      name: 'AI Tools',
    })
    rejects(() => posix['projects.createGroup']({ name: '' }))
    rejects(() => posix['projects.createGroup']({ name: '   ' }))
    rejects(() => posix['projects.createGroup']({ name: 'a\0b' }))
    rejects(() => posix['projects.createGroup']({ name: 'x'.repeat(101) }))

    expect(posix['projects.renameGroup']({ id: 'grp-1', name: ' Games ' })).toEqual({
      id: 'grp-1',
      name: 'Games',
    })
    rejects(() => posix['projects.renameGroup']({ id: '', name: 'Games' }))
    rejects(() => posix['projects.renameGroup']({ id: 'bad id', name: 'Games' }))
    rejects(() => posix['projects.renameGroup']({ id: 'grp-1', name: '   ' }))

    expect(posix['projects.deleteGroup']({ id: 'grp-1', extra: true })).toEqual({ id: 'grp-1' })
    rejects(() => posix['projects.deleteGroup']({ id: '' }))
    rejects(() => posix['projects.deleteGroup']({ id: 'bad id' }))

    expect(posix['projects.reorderGroups']({ ids: ['g2', 'g1', 'g2'] })).toEqual({
      ids: ['g2', 'g1'],
    })
    rejects(() => posix['projects.reorderGroups']({ ids: 'g1' }))
    rejects(() => posix['projects.reorderGroups']({ ids: [''] }))
    rejects(() => posix['projects.reorderGroups']({ ids: ['bad id'] }))
    rejects(() =>
      posix['projects.reorderGroups']({
        ids: Array.from({ length: 101 }, (_, i) => `g-${i}`),
      }),
    )

    expect(posix['bots.createGroup']({ name: ' Ops ', botIds: [' bot-a '], extra: 1 })).toEqual({
      name: 'Ops',
      botIds: ['bot-a'],
    })
    rejects(() => posix['bots.createGroup']({ name: ' ' }))
    rejects(() => posix['bots.createGroup']({ name: 'Ops', botIds: [''] }))
    rejects(() => posix['bots.renameGroup']({ id: 'bad id', name: 'Ops' }))
    rejects(() => posix['bots.deleteGroup']({ id: '' }))
    rejects(() => posix['bots.reorderGroups']({ ids: ['bad id'] }))
    expect(posix['bots.setGroup']({ botId: 'bot-a', groupId: null, extra: 1 })).toEqual({
      botId: 'bot-a',
      groupId: null,
    })
    rejects(() => posix['bots.setGroup']({ botId: 'bot-a' }))
    rejects(() => posix['bots.setGroup']({ botId: '', groupId: 'g1' }))
    expect(posix['bots.pin']({ botId: 'bot-a', pinned: true })).toEqual({
      botId: 'bot-a',
      pinned: true,
    })
    expect(posix['bots.pin']({ botId: 'bot-a', pinned: true, scope: 'sidebar' })).toEqual({
      botId: 'bot-a',
      pinned: true,
      scope: 'sidebar',
    })
    rejects(() => posix['bots.pin']({ botId: 'bot-a', pinned: true, scope: 'project' }))
    rejects(() => posix['bots.pin']({ botId: '', pinned: true }))
    expect(posix['bots.pinGroup']({ id: 'g1', pinned: true })).toEqual({ id: 'g1', pinned: true })
    rejects(() => posix['bots.pinGroup']({ id: 'bad id', pinned: true }))

    rejects(() => update({ path: '/a', scripts: 'pnpm dev' }))
    rejects(() => update({ path: '/a', scripts: [{ id: 'bad id', name: 'A', command: 'ls' }] }))
    rejects(() => update({ path: '/a', scripts: [{ id: 'a', name: 'A', command: 'ls\u202e' }] }))
    rejects(() =>
      update({
        path: '/a',
        scripts: [
          { id: 'dup', name: 'A', command: 'ls' },
          { id: 'dup', name: 'B', command: 'pwd' },
        ],
      }),
    )
    rejects(() => update({ path: '/a', ignoreRepositories: ['a/../../b'] }))
    rejects(() => update({ path: '/a', ignoreRepositories: ['a\0b'] }))
    rejects(() =>
      update({
        path: '/a',
        ignoreRepositories: Array.from({ length: 201 }, (_, i) => `repo-${i}`),
      }),
    )

    expect(posix['projects.rescan']({ path: '/a', extra: 1 })).toEqual({ path: '/a' })
    rejects(() => posix['projects.rescan']({ path: 'relative' }))
    rejects(() => windows['projects.rescan']({ path: '/posix' }))
    expect(posix['projects.refreshMissing'](undefined)).toBeUndefined()
    expect(posix['projects.refreshMissing']({})).toEqual({})
    expect(posix['projects.refreshMissing']({ path: '/a', extra: 1 })).toEqual({ path: '/a' })
    rejects(() => posix['projects.refreshMissing']({ path: 'relative' }))
    rejects(() => windows['projects.refreshMissing']({ path: '/posix' }))

    expect(posix['projects.detectIcons']({ path: '/a', extra: 1 })).toEqual({ path: '/a' })
    rejects(() => posix['projects.detectIcons']({ path: 'relative' }))
    rejects(() => windows['projects.detectIcons']({ path: '/posix' }))

    expect(posix['projects.deepScan']({ path: '/a' })).toEqual({ path: '/a' })
    expect(posix['projects.deepScan']({ path: '/a', scanId: 'scan-1', extra: true })).toEqual({
      path: '/a',
      scanId: 'scan-1',
    })
    rejects(() => posix['projects.deepScan']({ path: 'relative' }))
    rejects(() => posix['projects.deepScan']({ path: '/a', scanId: '' }))
    rejects(() => windows['projects.deepScan']({ path: '/posix' }))

    expect(posix['projects.cancelDeepScan']({ path: '/a' })).toEqual({ path: '/a' })
    expect(posix['projects.cancelDeepScan']({ path: '/a', scanId: 'scan-1' })).toEqual({
      path: '/a',
      scanId: 'scan-1',
    })
    rejects(() => posix['projects.cancelDeepScan']({ path: '/a', scanId: '' }))

    expect(
      posix['projects.addRepository']({ path: '/a', repositoryPath: '/a/packages/nested/repo' }),
    ).toEqual({ path: '/a', repositoryPath: '/a/packages/nested/repo' })
    rejects(() => posix['projects.addRepository']({ path: '/a', repositoryPath: 'relative' }))
    rejects(() => windows['projects.addRepository']({ path: 'C:\\a', repositoryPath: '/posix' }))

    expect(posix['projects.checkOpen']({ path: '/a' })).toEqual({ path: '/a' })
    rejects(() => posix['projects.checkOpen']({ path: 'relative' }))
    expect(posix['projects.add']({ path: '/a' })).toEqual({ path: '/a' })
    expect(posix['projects.add']({ path: '/a', asNew: true })).toEqual({ path: '/a', asNew: true })
    rejects(() => posix['projects.add']({ path: '/a', asNew: 'yes' }))
    rejects(() => posix['projects.add']({ path: 'relative', asNew: true }))

    for (const method of ['projects.checkFolder', 'projects.changeFolder'] as const) {
      expect(posix[method]({ path: '/a', to: '/b' })).toEqual({ path: '/a', to: '/b' })
      rejects(() => posix[method]({ path: '/a' }))
      rejects(() => posix[method]({ path: '/a', to: 'relative' }))
      rejects(() => posix[method]({ path: 'relative', to: '/b' }))
      rejects(() => windows[method]({ path: 'C:\\a', to: '/posix' }))
    }
  })

  it('keeps optional fields out when absent', () => {
    expect(
      posix['sessions.create']({ agentId: 'codex', projectPath: '/p', parentId: undefined }),
    ).toEqual({ agentId: 'codex', projectPath: '/p' })
    expect(posix['sessions.create']({ agentId: 'codex', projectPath: null })).toEqual({
      agentId: 'codex',
      projectPath: null,
    })
    rejects(() => posix['sessions.create']({ agentId: 'codex' }))
    expect(
      posix['agents.listSessions']({ agentId: 'codex', projectPath: '/p', cursor: '10' }),
    ).toEqual({ agentId: 'codex', projectPath: '/p', cursor: '10' })
    expect(
      posix['agents.listSessions']({ agentId: 'codex', projectPath: '/p', allFolders: true }),
    ).toEqual({ agentId: 'codex', projectPath: '/p', allFolders: true })
    expect(
      posix['agents.listSessions']({ agentId: 'codex', projectPath: '/p', allFolders: 'yes' }),
    ).toEqual({ agentId: 'codex', projectPath: '/p' })
  })

  it('takes only positions and records that a page of requests gave', () => {
    const page = posix['sessions.modelRequests']
    expect(page({ sessionId: 's', before: '1048576' })).toEqual({
      sessionId: 's',
      before: '1048576',
    })
    // OpenCode's cursor, base64url JSON.
    const cursor = 'eyJpZCI6Im1zZ18xIiwib3JkZXIiOiJkZXNjIn0'
    expect(page({ sessionId: 's', before: cursor })).toEqual({ sessionId: 's', before: cursor })
    rejects(() => page({ sessionId: 's', before: '../x' }))
    rejects(() => page({ sessionId: 's', before: 'a?b=1' }))
    rejects(() => page({ sessionId: 's', before: 'a'.repeat(1025) }))

    const raw = posix['sessions.modelRequestRaw']
    const forked = 'msg_1f4cca296002HjLI6zKqIJOfL8_4'
    for (const handle of [
      'system',
      '0-120,300-512',
      'msg_1719e27e3001dJjIgtp6QtBkpk,msg_b2',
      forked,
      `msg_b2,${forked}`,
    ]) {
      expect(raw({ sessionId: 's', raw: handle })).toEqual({ sessionId: 's', raw: handle })
    }
    for (const handle of [
      'msg_',
      'msg_a/../b',
      '0-1,msg_a',
      'ses_a',
      '/api/session/x',
      'msg_a_4/../b',
      'msg_a.4',
      'msg_a_4,',
    ]) {
      rejects(() => raw({ sessionId: 's', raw: handle }))
    }
  })

  it('takes a forced plan limits read only as a flag', () => {
    const refresh = posix['agents.refreshLimits']
    expect(refresh({ agentId: 'codex' })).toEqual({ agentId: 'codex' })
    expect(refresh({ agentId: 'codex', force: true })).toEqual({ agentId: 'codex', force: true })
    rejects(() => refresh({ agentId: 'codex', force: 'yes' }))
    expect(refresh({ agentId: 'codex', force: true, extra: 1 })).toEqual({
      agentId: 'codex',
      force: true,
    })
  })

  it('takes refreshAccount flags only as booleans', () => {
    const refresh = posix['agents.refreshAccount']
    expect(refresh({ agentId: 'antigravity' })).toEqual({ agentId: 'antigravity' })
    expect(refresh({ agentId: 'antigravity', force: true, afterSignIn: true })).toEqual({
      agentId: 'antigravity',
      force: true,
      afterSignIn: true,
    })
    rejects(() => refresh({ agentId: 'antigravity', afterSignIn: 'yes' }))
    expect(refresh({ agentId: 'antigravity', afterSignIn: false, extra: 1 })).toEqual({
      agentId: 'antigravity',
      afterSignIn: false,
    })
  })

  it('takes a model to pin only with a model value and a pinned flag', () => {
    const pin = posix['agents.pinModel']
    expect(pin({ agentId: 'opencode', model: 'deepseek/deepseek-v4-pro', pinned: true })).toEqual({
      agentId: 'opencode',
      model: 'deepseek/deepseek-v4-pro',
      pinned: true,
    })
    rejects(() => pin({ agentId: 'opencode', model: '', pinned: true }))
    rejects(() => pin({ agentId: 'opencode', model: 'x'.repeat(4097), pinned: true }))
    rejects(() => pin({ agentId: 'opencode', model: 'opus', pinned: 'yes' }))
    rejects(() => pin({ agentId: 'opencode', model: 'opus' }))
    rejects(() => pin({ agentId: 'unknown-agent', model: 'opus', pinned: false }))
  })

  it('takes an agent’s pins only as a list of up to eight model values, each once', () => {
    const set = posix['agents.setPinnedModels']
    expect(set({ agentId: 'opencode', models: ['deepseek/deepseek-v4-pro', 'opus'] })).toEqual({
      agentId: 'opencode',
      models: ['deepseek/deepseek-v4-pro', 'opus'],
    })
    expect(set({ agentId: 'claude-code', models: [] })).toEqual({
      agentId: 'claude-code',
      models: [],
    })
    expect(set({ agentId: 'opencode', models: ['opus'], reorder: true })).toEqual({
      agentId: 'opencode',
      models: ['opus'],
      reorder: true,
    })
    rejects(() => set({ agentId: 'opencode', models: ['opus'], reorder: 'yes' }))
    const eight = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
    expect(set({ agentId: 'opencode', models: eight })).toEqual({
      agentId: 'opencode',
      models: eight,
    })
    rejects(() => set({ agentId: 'opencode', models: [...eight, 'i'] }))
    rejects(() => set({ agentId: 'opencode', models: ['opus', 'opus'] }))
    rejects(() => set({ agentId: 'opencode', models: ['opus', ''] }))
    rejects(() => set({ agentId: 'opencode', models: ['x'.repeat(4097)] }))
    rejects(() => set({ agentId: 'opencode', models: [7] }))
    rejects(() => set({ agentId: 'opencode', models: 'opus' }))
    rejects(() => set({ agentId: 'opencode' }))
    rejects(() => set({ agentId: 'unknown-agent', models: ['opus'] }))
  })

  it('takes a reset credit to spend only with a credit id and a UUID v4 request id', () => {
    const spend = posix['agents.spendReset']
    const requestId = '0b0e7a52-6d0c-4a6e-9a3b-0d6f6f0c2a11'
    expect(spend({ agentId: 'codex', creditId: 'RateLimitResetCredit_abc-1', requestId })).toEqual({
      agentId: 'codex',
      creditId: 'RateLimitResetCredit_abc-1',
      requestId,
    })
    rejects(() => spend({ agentId: 'codex', creditId: '../consume?x=1', requestId }))
    rejects(() => spend({ agentId: 'codex', creditId: '', requestId }))
    rejects(() => spend({ agentId: 'codex', creditId: 'a', requestId: 'again' }))
    rejects(() => spend({ agentId: 'codex', creditId: 'a' }))
    rejects(() => spend({ agentId: 'nobody', creditId: 'a', requestId }))
  })

  it('checks a switch to another agent', () => {
    const switchAgent = posix['sessions.switchAgent']
    const content = [{ type: 'text', text: 'go on' }]
    expect(switchAgent({ sessionId: 's', agentId: 'codex', content, extra: 1 })).toEqual({
      sessionId: 's',
      agentId: 'codex',
      content,
    })
    expect(
      switchAgent({
        sessionId: 's',
        agentId: 'codex',
        content,
        options: { model: 'gpt-5.5', fast: true },
        summarize: true,
      }),
    ).toEqual({
      sessionId: 's',
      agentId: 'codex',
      content,
      options: { model: 'gpt-5.5', fast: true },
      summarize: true,
    })
    expect(switchAgent({ sessionId: 's', agentId: 'codex', content, summarize: false })).toEqual({
      sessionId: 's',
      agentId: 'codex',
      content,
    })
    rejects(() => switchAgent({ sessionId: 's', agentId: 'other', content }))
    rejects(() => switchAgent({ sessionId: 's', agentId: 'codex' }))
    rejects(() => switchAgent({ sessionId: 's', agentId: 'codex', content, summarize: 'yes' }))
    rejects(() => switchAgent({ sessionId: 's', agentId: 'codex', content, options: { a: {} } }))
    rejects(() => switchAgent({ agentId: 'codex', content }))
  })

  it('checks sessions.retry with and without optional switchAgent', () => {
    const retry = posix['sessions.retry']
    expect(retry({ sessionId: 's', extra: 1 })).toEqual({ sessionId: 's' })
    expect(retry({ sessionId: 's', startOver: true })).toEqual({ sessionId: 's', startOver: true })
    expect(() => retry({ sessionId: 's', startOver: 'yes' })).toThrow()
    expect(
      retry({
        sessionId: 's',
        switchAgent: {
          agentId: 'antigravity~2',
          options: { model: 'gemini-4-neon' },
          provider: null,
          summarize: true,
          language: 'zh-CN',
        },
      }),
    ).toEqual({
      sessionId: 's',
      switchAgent: {
        agentId: 'antigravity~2',
        options: { model: 'gemini-4-neon' },
        provider: null,
        summarize: true,
        language: 'zh-CN',
      },
    })
    expect(
      retry({
        sessionId: 's',
        switchAgent: { agentId: 'codex', summarize: false },
      }),
    ).toEqual({
      sessionId: 's',
      switchAgent: { agentId: 'codex' },
    })
    rejects(() => retry({ sessionId: 's', switchAgent: 'codex' }))
    rejects(() => retry({ sessionId: 's', switchAgent: { agentId: 'other' } }))
    rejects(() => retry({ sessionId: 's', switchAgent: { agentId: 'codex', summarize: 'yes' } }))
    rejects(() =>
      retry({ sessionId: 's', switchAgent: { agentId: 'codex', options: { model: {} } } }),
    )
  })

  it('checks manual task delegation requests', () => {
    const delegateAgents = posix['sessions.delegateAgents']
    expect(delegateAgents({ sessionId: 's', extra: 1 })).toEqual({ sessionId: 's' })
    rejects(() => delegateAgents({}))

    const delegate = posix['sessions.delegate']
    const content = [{ type: 'text', text: 'Run the test suite' }]
    expect(delegate({ sessionId: 's', agentId: 'codex', content, extra: 1 })).toEqual({
      sessionId: 's',
      agentId: 'codex',
      content,
    })
    expect(
      delegate({
        sessionId: 's',
        agentId: 'codex',
        content,
        mode: 'workspace-write',
        title: 'Test run',
      }),
    ).toEqual({
      sessionId: 's',
      agentId: 'codex',
      content,
      mode: 'workspace-write',
      title: 'Test run',
    })
    rejects(() => delegate({ sessionId: 's', agentId: 'unknown', content }))
    rejects(() => delegate({ sessionId: 's', agentId: 'codex' }))
    rejects(() => delegate({ sessionId: 's', agentId: 'codex', content, title: '   ' }))
    rejects(() => delegate({ sessionId: 's', agentId: 'codex', content, mode: '' }))
    rejects(() => delegate({ agentId: 'codex', content }))
  })

  it('checks the file requests', () => {
    expect(posix['files.list']({ projectPath: '/p', extra: 1 })).toEqual({ projectPath: '/p' })
    expect(posix['files.list']({ projectPath: '/p', known: 'ab' })).toEqual({
      projectPath: '/p',
      known: 'ab',
    })
    expect(posix['files.list']({ projectPath: '/p', background: true })).toEqual({
      projectPath: '/p',
      background: true,
    })
    rejects(() => posix['files.list']({ projectPath: '/p', known: 1 }))
    rejects(() => posix['files.list']({ projectPath: '/p', background: 'yes' }))
    rejects(() => posix['files.list']({ projectPath: 'p' }))

    const listFolder = posix['files.listFolder']
    expect(listFolder({ projectPath: '/p', path: 'dist', extra: 1 })).toEqual({
      projectPath: '/p',
      path: 'dist',
    })
    expect(listFolder({ projectPath: '/p', path: 'dist', sessionId: 'bot-s1' })).toEqual({
      projectPath: '/p',
      path: 'dist',
      sessionId: 'bot-s1',
    })
    rejects(() => listFolder({ projectPath: '/p', path: 'dist', sessionId: '' }))
    rejects(() => listFolder({ projectPath: '/p', path: 'dist', sessionId: 42 }))
    rejects(() => listFolder({ projectPath: '/p' }))
    rejects(() => listFolder({ projectPath: '/p', path: '' }))
    rejects(() => listFolder({ projectPath: '/p', path: '/etc' }))
    rejects(() => listFolder({ projectPath: '/p', path: 'a\0b' }))
    rejects(() => listFolder({ projectPath: 'p', path: 'dist' }))
    rejects(() => windows['files.listFolder']({ projectPath: 'C:\\p', path: 'C:\\Windows' }))

    const stat = posix['files.stat']
    expect(stat({ projectPath: '/p', path: 'docs/报告.md', extra: 1 })).toEqual({
      projectPath: '/p',
      path: 'docs/报告.md',
    })
    expect(stat({ projectPath: '/p', path: 'docs/报告.md', sessionId: 'bot-s1' })).toEqual({
      projectPath: '/p',
      path: 'docs/报告.md',
      sessionId: 'bot-s1',
    })
    rejects(() => stat({ projectPath: '/p', path: 'docs/报告.md', sessionId: '' }))
    rejects(() => stat({ projectPath: '/p' }))
    rejects(() => stat({ projectPath: '/p', path: '' }))
    rejects(() => stat({ projectPath: '/p', path: '/etc/passwd' }))
    rejects(() => stat({ projectPath: '/p', path: 'a\0b' }))
    rejects(() => stat({ projectPath: 'p', path: 'docs/报告.md' }))
    rejects(() => windows['files.stat']({ projectPath: 'C:\\p', path: 'C:\\Windows\\a.ini' }))
    rejects(() => windows['files.stat']({ projectPath: 'C:\\p', path: '\\\\server\\share\\a' }))
    rejects(() => windows['files.stat']({ projectPath: 'C:\\p', path: '\\Windows\\a.ini' }))
    expect(windows['files.stat']({ projectPath: 'C:\\p', path: 'docs/报告.md' })).toEqual({
      projectPath: 'C:\\p',
      path: 'docs/报告.md',
    })

    const outside = posix['files.statOutside']
    expect(outside({ projectPath: '/p', path: '~/a b.md', extra: 1 })).toEqual({
      projectPath: '/p',
      path: '~/a b.md',
    })
    rejects(() => outside({ projectPath: '/p', path: 'docs/a.md' }))
    rejects(() => outside({ projectPath: '/p', path: '/a\0b' }))
    rejects(() => outside({ path: '/tmp/a.md' }))

    const read = posix['files.read']
    expect(read({ projectPath: '/p', path: 'src/a.ts', extra: 1 })).toEqual({
      projectPath: '/p',
      path: 'src/a.ts',
    })
    expect(read({ projectPath: '/p', path: 'src/a.ts', sessionId: 'bot-s1' })).toEqual({
      projectPath: '/p',
      path: 'src/a.ts',
      sessionId: 'bot-s1',
    })
    rejects(() => read({ projectPath: '/p', path: 'src/a.ts', sessionId: '' }))
    rejects(() => read({ projectPath: '/p', path: 'src/a.ts', sessionId: 99 }))
    expect(read({ projectPath: '/p', path: 'logo.svg', asText: true })).toEqual({
      projectPath: '/p',
      path: 'logo.svg',
      asText: true,
    })
    rejects(() => read({ projectPath: '/p', path: 'logo.svg', asText: 'yes' }))
    rejects(() => read({ projectPath: '/p' }))
    rejects(() => read({ projectPath: '/p', path: '' }))
    rejects(() => read({ projectPath: '/p', path: 3 }))
    rejects(() => read({ projectPath: '/p', path: '/etc/hosts' }))
    rejects(() => read({ projectPath: '/p', path: 'a\0b' }))
    rejects(() => read({ projectPath: '/p', path: 'x'.repeat(32_768) }))
    rejects(() => read({ projectPath: 'p', path: 'a.ts' }))
    rejects(() => windows['files.read']({ projectPath: 'C:\\p', path: 'C:\\Windows\\a.ini' }))
    rejects(() => windows['files.read']({ projectPath: 'C:\\p', path: '\\\\server\\share\\a' }))
    rejects(() => windows['files.read']({ projectPath: 'C:\\p', path: '\\Windows\\a.ini' }))
    expect(windows['files.read']({ projectPath: 'C:\\p', path: 'src/a.ts' })).toMatchObject({})

    // The host decides which files of the session's folder it serves.
    const preview = posix['files.preview']
    expect(preview({ sessionId: 's', path: 'site/index.html', extra: 1 })).toEqual({
      sessionId: 's',
      path: 'site/index.html',
    })
    rejects(() => preview({ path: 'index.html' }))
    rejects(() => preview({ sessionId: '', path: 'index.html' }))
    rejects(() => preview({ sessionId: 's' }))
    rejects(() => preview({ sessionId: 's', path: '' }))
    rejects(() => preview({ sessionId: 's', path: '/etc/index.html' }))
    rejects(() => preview({ sessionId: 's', path: 'a\0b.html' }))
    rejects(() => preview({ sessionId: 's', path: 'x'.repeat(32_768) }))
    rejects(() => windows['files.preview']({ sessionId: 's', path: 'C:\\a\\index.html' }))
    rejects(() => windows['files.preview']({ sessionId: 's', path: '\\\\server\\a.html' }))

    // A thread may name any path; the host decides what it grants.
    const media = posix['media.open']
    expect(media({ projectPath: '/p', path: '/etc/a b.png', sessionId: 's', extra: 1 })).toEqual({
      projectPath: '/p',
      path: '/etc/a b.png',
      sessionId: 's',
    })
    rejects(() => media({ projectPath: '/p', path: '/a.png' }))
    rejects(() => media({ projectPath: 'p', path: '/a.png', sessionId: 's' }))
    rejects(() => media({ projectPath: '/p', path: 'a\0b.png', sessionId: 's' }))
    rejects(() => media({ projectPath: '/p', path: '', sessionId: 's' }))
    // A device's remote host may ask without a session, for a file in the project only.
    const authorize = posix['media.authorize']
    expect(authorize({ projectPath: '/p', path: 'a.png', extra: 1 })).toEqual({
      projectPath: '/p',
      path: 'a.png',
    })
    expect(authorize({ projectPath: '/p', path: '/a.png', sessionId: 's' })).toEqual({
      projectPath: '/p',
      path: '/a.png',
      sessionId: 's',
    })
    expect(authorize({ projectPath: '/p', path: 'deck.pptx', grantSessionId: 'bot-s1' })).toEqual({
      projectPath: '/p',
      path: 'deck.pptx',
      grantSessionId: 'bot-s1',
    })
    rejects(() => authorize({ projectPath: '/p', path: 'deck.pptx', grantSessionId: '' }))
    rejects(() => authorize({ projectPath: '/p', path: 'deck.pptx', grantSessionId: 5 }))
    rejects(() => authorize({ projectPath: '/p', path: 'a.png', sessionId: 3 }))
    rejects(() => authorize({ projectPath: '/p', path: 'a.png', sessionId: '' }))
    rejects(() => authorize({ projectPath: '/p', path: 'a\0b.png' }))

    // An agent's own file names its session; the host decides whether it lies in its folder.
    const folder = posix['files.agentFolder']
    expect(folder({ sessionId: 's', extra: 1 })).toEqual({ sessionId: 's' })
    rejects(() => folder({}))
    rejects(() => folder({ sessionId: '' }))
    rejects(() => folder({ sessionId: 3 }))
    const own = posix['files.readAgentFile']
    expect(own({ sessionId: 's', path: '/Users/me/.gemini/plan.md', extra: 1 })).toEqual({
      sessionId: 's',
      path: '/Users/me/.gemini/plan.md',
    })
    rejects(() => own({ sessionId: 's', path: 'plan.md' }))
    rejects(() => own({ sessionId: 's', path: '' }))
    rejects(() => own({ sessionId: 's', path: '/a\0b.md' }))
    rejects(() => own({ sessionId: 's', path: `/${'x'.repeat(32_768)}` }))
    rejects(() => own({ sessionId: 's', path: 'file:///Users/me/plan.md' }))
    rejects(() => own({ path: '/a.md' }))
    rejects(() => own({ sessionId: '', path: '/a.md' }))
    rejects(() => windows['files.readAgentFile']({ sessionId: 's', path: '\\Users\\plan.md' }))
    expect(windows['files.readAgentFile']({ sessionId: 's', path: 'C:\\a\\plan.md' })).toEqual({
      sessionId: 's',
      path: 'C:\\a\\plan.md',
    })

    const encoding = posix['files.setEncoding']
    expect(
      encoding({ projectPath: '/p', path: 'src/a.cs', encoding: 'gb18030', extra: 1 }),
    ).toEqual({ projectPath: '/p', path: 'src/a.cs', encoding: 'gb18030' })
    expect(
      encoding({ projectPath: '/p', path: 'a', encoding: null, repository: true, sessionId: 's' }),
    ).toEqual({ projectPath: '/p', path: 'a', encoding: null, repository: true, sessionId: 's' })
    rejects(() => encoding({ projectPath: '/p', path: 'a' }))
    rejects(() => encoding({ projectPath: '/p', path: 'a', encoding: 'utf-7' }))
    rejects(() => encoding({ projectPath: 'p', path: 'a', encoding: null }))
    rejects(() => encoding({ projectPath: '/p', path: '../a', encoding: null }))
    rejects(() => encoding({ projectPath: '/p', path: '../a', encoding: null, repository: true }))
    rejects(() => encoding({ projectPath: '/p', path: '/a', encoding: null, repository: true }))

    const search = posix['files.search']
    expect(search({ projectPath: '/p', query: 'needle', extra: 1 })).toEqual({
      projectPath: '/p',
      query: 'needle',
    })
    rejects(() => search({ projectPath: '/p', query: '' }))
    rejects(() => search({ projectPath: '/p', query: 'x'.repeat(4_097) }))
    rejects(() => search({ projectPath: '/p' }))
    rejects(() => search({ projectPath: 'p', query: 'x' }))

    const sessionSearch = posix['sessions.search']
    expect(sessionSearch({ query: 'needle', extra: 1 })).toEqual({ query: 'needle' })
    expect(sessionSearch({ query: 'needle', includeArchived: true })).toEqual({
      query: 'needle',
      includeArchived: true,
    })
    expect(sessionSearch({ query: 'needle', includeArchived: false })).toEqual({
      query: 'needle',
      includeArchived: false,
    })
    rejects(() => sessionSearch({ query: 'needle', includeArchived: 'yes' }))
    rejects(() => sessionSearch({ query: 123 }))

    const write = posix['files.write']
    expect(write({ projectPath: '/p', path: 'a.ts', text: 'x', version: 'v1', extra: 1 })).toEqual({
      projectPath: '/p',
      path: 'a.ts',
      text: 'x',
      version: 'v1',
    })
    expect(write({ projectPath: '/p', path: 'a.ts', text: '', version: null })).toMatchObject({
      text: '',
      version: null,
    })
    rejects(() => write({ projectPath: '/p', path: 'a.ts', text: 'x' }))
    rejects(() => write({ projectPath: '/p', path: 'a.ts', text: 1, version: null }))
    rejects(() => write({ projectPath: '/p', path: 'a.ts', text: 'x', version: '' }))
    rejects(() => write({ projectPath: '/p', path: '/etc/hosts', text: 'x', version: null }))
    rejects(() =>
      write({ projectPath: '/p', path: 'a.ts', text: 'x'.repeat(1024 * 1024 + 1), version: null }),
    )
    expect(
      write({
        projectPath: '/p',
        path: 'report.html',
        text: 'x'.repeat(2_500_000),
        version: null,
      }),
    ).toMatchObject({ path: 'report.html', version: null })
    rejects(() =>
      write({
        projectPath: '/p',
        path: 'report.html',
        text: 'x'.repeat(10_000_001),
        version: null,
      }),
    )
  })

  it('checks the paths of file operations', () => {
    const create = posix['files.create']
    expect(create({ projectPath: '/p', path: 'a/b.ts', kind: 'file', extra: 1 })).toEqual({
      projectPath: '/p',
      path: 'a/b.ts',
      kind: 'file',
    })
    rejects(() => create({ projectPath: '/p', path: 'a', kind: 'link' }))
    rejects(() => create({ projectPath: '/p', path: '/etc/x', kind: 'file' }))
    rejects(() => create({ projectPath: 'p', path: 'a', kind: 'file' }))
    rejects(() => windows['files.create']({ projectPath: 'C:\\p', path: 'D:\\x', kind: 'file' }))

    const rename = posix['files.rename']
    expect(rename({ projectPath: '/p', from: 'a', to: 'b/a' })).toEqual({
      projectPath: '/p',
      from: 'a',
      to: 'b/a',
    })
    rejects(() => rename({ projectPath: '/p', from: 'a', to: '/b' }))
    rejects(() => rename({ projectPath: '/p', from: 'a\0', to: 'b' }))
    rejects(() => rename({ projectPath: '/p', from: 'a' }))

    const move = posix['files.move']
    expect(move({ projectPath: '/p', paths: ['a', 'b/c'], folder: '' })).toEqual({
      projectPath: '/p',
      paths: ['a', 'b/c'],
      folder: '',
    })
    rejects(() => move({ projectPath: '/p', paths: [], folder: '' }))
    rejects(() => move({ projectPath: '/p', paths: ['/a'], folder: '' }))
    rejects(() => move({ projectPath: '/p', paths: ['a'], folder: '/tmp' }))
    rejects(() => move({ projectPath: '/p', paths: 'a', folder: '' }))

    const copy = posix['files.copy']
    expect(copy({ projectPath: '/p', paths: ['a', 'b/c'], folder: '' })).toEqual({
      projectPath: '/p',
      paths: ['a', 'b/c'],
      folder: '',
    })
    rejects(() => copy({ projectPath: '/p', paths: [], folder: '' }))
    rejects(() => copy({ projectPath: '/p', paths: ['/a'], folder: '' }))
    rejects(() => copy({ projectPath: '/p', paths: ['a'], folder: '/tmp' }))
    rejects(() => copy({ projectPath: '/p', paths: 'a', folder: '' }))

    const upload = posix['files.upload']
    const data = new ArrayBuffer(3)
    expect(upload({ projectPath: '/p', path: 'a/b.png', source: { bytes: data } })).toEqual({
      projectPath: '/p',
      path: 'a/b.png',
      source: { bytes: data },
    })
    expect(
      upload({
        projectPath: '/p',
        path: 'a',
        source: { grantId: 'g', path: '/etc' },
        replace: true,
      }),
    ).toEqual({ projectPath: '/p', path: 'a', source: { grantId: 'g' }, replace: true })
    expect(upload({ projectPath: '/p', path: 'e', source: { bytes: new ArrayBuffer(0) } })).toEqual(
      { projectPath: '/p', path: 'e', source: { bytes: new ArrayBuffer(0) } },
    )
    rejects(() => upload({ projectPath: '/p', path: '/etc/x', source: { bytes: data } }))
    rejects(() => upload({ projectPath: '/p', path: 'a', source: { path: '/etc/passwd' } }))
    rejects(() => upload({ projectPath: '/p', path: 'a', source: { bytes: 'abc' } }))
    rejects(() => upload({ projectPath: '/p', path: 'a', source: { bytes: data }, replace: 1 }))
    rejects(() =>
      upload({
        projectPath: '/p',
        path: 'a',
        source: { bytes: new ArrayBuffer(20 * 1024 * 1024 + 1) },
      }),
    )

    const remove = posix['files.delete']
    expect(remove({ projectPath: '/p', paths: ['a'] })).toEqual({ projectPath: '/p', paths: ['a'] })
    expect(remove({ projectPath: '/p', paths: ['a'], permanently: true })).toMatchObject({
      permanently: true,
    })
    rejects(() => remove({ projectPath: '/p', paths: ['a'], permanently: 'yes' }))
    rejects(() => remove({ projectPath: '/p', paths: [1] }))
    rejects(() => remove({ projectPath: '/p', paths: ['/'] }))
    rejects(() => remove({ projectPath: '/p', paths: Array(10_001).fill('a') }))
  })
})

describe('routine requests', () => {
  const draft = {
    name: '',
    prompt: 'Summarize the open pull requests',
    agentId: 'claude-code',
    projectPath: null,
    options: [],
    trigger: { kind: 'schedule', schedule: { kind: 'weekly', days: [1], time: '09:00' } },
    scope: { level: 'read', web: false },
    timeLimitMinutes: 60,
  }

  it('preserves enabled on routine creation only when supplied as a boolean', () => {
    const create = posix['routines.create']
    expect(create({ ...draft, enabled: false }).enabled).toBe(false)
    expect(create({ ...draft, enabled: true }).enabled).toBe(true)
    expect(create(draft)).not.toHaveProperty('enabled')
    rejects(() => create({ ...draft, enabled: 'false' }))
    rejects(() => create({ ...draft, enabled: null }))
  })

  it('keeps the sessions of 100 runs unless the draft chooses another of the choices', () => {
    expect(posix['routines.create'](draft)).toMatchObject({ keptRunSessions: 100 })
    expect(posix['routines.create']({ ...draft, keptRunSessions: 25 })).toMatchObject({
      keptRunSessions: 25,
    })
    rejects(() => posix['routines.create']({ ...draft, keptRunSessions: 30 }))
    rejects(() => posix['routines.create']({ ...draft, keptRunSessions: '100' }))
  })

  it('changes the kept run sessions only to one of the choices', () => {
    const routineId = 'r-0123456789ab'
    expect(posix['routines.update']({ routineId, changes: { keptRunSessions: 10 } })).toEqual({
      routineId,
      changes: { keptRunSessions: 10 },
    })
    rejects(() => posix['routines.update']({ routineId, changes: { keptRunSessions: 0 } }))
    rejects(() => posix['routines.update']({ routineId, changes: { keptRunSessions: 1000 } }))
  })

  it('takes the mark to keep all only as a boolean, and counts for one of the choices', () => {
    const routineId = 'r-0123456789ab'
    const all = { keptRunSessions: 200, keepAllRunSessions: true }
    expect(posix['routines.create']({ ...draft, ...all })).toMatchObject(all)
    expect(posix['routines.update']({ routineId, changes: all })).toEqual({
      routineId,
      changes: all,
    })
    rejects(() => posix['routines.create']({ ...draft, keepAllRunSessions: 'yes' }))
    rejects(() => posix['routines.update']({ routineId, changes: { keepAllRunSessions: 1 } }))
    expect(posix['routines.countRemoved']({ routineId, keptRunSessions: 10 })).toEqual({
      routineId,
      keptRunSessions: 10,
    })
    rejects(() => posix['routines.countRemoved']({ routineId, keptRunSessions: 30 }))
    rejects(() => posix['routines.countRemoved']({ keptRunSessions: 10 }))
  })

  it('validates botId on routine create and update', () => {
    const routineId = 'r-0123456789ab'
    expect(posix['routines.create'](draft)).not.toHaveProperty('botId')
    expect(posix['routines.create']({ ...draft, botId: 'bot-1' })).toMatchObject({
      botId: 'bot-1',
    })
    expect(posix['routines.create']({ ...draft, botId: null })).toMatchObject({ botId: null })
    expect(posix['routines.create']({ ...draft, botId: '' })).toMatchObject({ botId: null })
    rejects(() => posix['routines.create']({ ...draft, botId: 123 }))

    expect(posix['routines.update']({ routineId, changes: { botId: 'bot-1' } })).toEqual({
      routineId,
      changes: { botId: 'bot-1' },
    })
    expect(posix['routines.update']({ routineId, changes: { botId: null } })).toEqual({
      routineId,
      changes: { botId: null },
    })
    expect(posix['routines.update']({ routineId, changes: { botId: '' } })).toEqual({
      routineId,
      changes: { botId: null },
    })
    expect(posix['routines.update']({ routineId, changes: { name: 'Daily' } })).toEqual({
      routineId,
      changes: { name: 'Daily' },
    })
    rejects(() => posix['routines.update']({ routineId, changes: { botId: 123 } }))

    expect(posix['routines.create']({ ...draft, inheritBotAgent: true })).toMatchObject({
      inheritBotAgent: true,
    })
    expect(posix['routines.create']({ ...draft, inheritBotAgent: false })).toMatchObject({
      inheritBotAgent: false,
    })
    rejects(() => posix['routines.create']({ ...draft, inheritBotAgent: 'yes' }))
    expect(posix['routines.update']({ routineId, changes: { inheritBotAgent: true } })).toEqual({
      routineId,
      changes: { inheritBotAgent: true },
    })
    expect(posix['routines.update']({ routineId, changes: { inheritBotAgent: false } })).toEqual({
      routineId,
      changes: { inheritBotAgent: false },
    })
    rejects(() => posix['routines.update']({ routineId, changes: { inheritBotAgent: 1 } }))

    expect(posix['routines.create'](draft)).not.toHaveProperty('reportPolicy')
    expect(posix['routines.create']({ ...draft, reportPolicy: 'always' })).toMatchObject({
      reportPolicy: 'always',
    })
    expect(posix['routines.create']({ ...draft, reportPolicy: 'on_error' })).toMatchObject({
      reportPolicy: 'on_error',
    })
    expect(posix['routines.create']({ ...draft, reportPolicy: 'never' })).toMatchObject({
      reportPolicy: 'never',
    })
    rejects(() => posix['routines.create']({ ...draft, reportPolicy: 'silent' }))
    rejects(() => posix['routines.create']({ ...draft, reportPolicy: null }))
    rejects(() => posix['routines.create']({ ...draft, reportPolicy: false }))
    expect(posix['routines.update']({ routineId, changes: { reportPolicy: 'on_error' } })).toEqual({
      routineId,
      changes: { reportPolicy: 'on_error' },
    })
    expect(posix['routines.update']({ routineId, changes: { reportPolicy: 'never' } })).toEqual({
      routineId,
      changes: { reportPolicy: 'never' },
    })
    expect(posix['routines.update']({ routineId, changes: { reportPolicy: 'always' } })).toEqual({
      routineId,
      changes: { reportPolicy: 'always' },
    })
    rejects(() => posix['routines.update']({ routineId, changes: { reportPolicy: 'invalid' } }))
    rejects(() => posix['routines.update']({ routineId, changes: { reportPolicy: null } }))
  })

  it('validates optional schedule.timeZone on routine create and update (#5979)', () => {
    const routineId = 'r-0123456789ab'
    expect(
      posix['routines.create']({
        ...draft,
        trigger: {
          kind: 'schedule',
          schedule: { kind: 'once', at: '2026-12-15T09:00', timeZone: 'UTC' },
        },
      }),
    ).toMatchObject({
      trigger: {
        kind: 'schedule',
        schedule: { kind: 'once', at: '2026-12-15T09:00', timeZone: 'UTC' },
      },
    })
    expect(
      posix['routines.update']({
        routineId,
        changes: {
          trigger: {
            kind: 'schedule',
            schedule: { kind: 'cron', expression: '0 9 * * 1-5', timeZone: 'Asia/Shanghai' },
          },
        },
      }),
    ).toEqual({
      routineId,
      changes: {
        trigger: {
          kind: 'schedule',
          schedule: { kind: 'cron', expression: '0 9 * * 1-5', timeZone: 'Asia/Shanghai' },
        },
      },
    })
    // Legacy schedules without timeZone remain accepted.
    expect(
      posix['routines.create']({
        ...draft,
        trigger: { kind: 'schedule', schedule: { kind: 'once', at: '2026-12-15T09:00' } },
      }),
    ).toMatchObject({
      trigger: { kind: 'schedule', schedule: { kind: 'once', at: '2026-12-15T09:00' } },
    })
    rejects(() =>
      posix['routines.create']({
        ...draft,
        trigger: {
          kind: 'schedule',
          schedule: { kind: 'once', at: '2026-12-15T09:00', timeZone: 'Invalid/Zone' },
        },
      }),
    )
    rejects(() =>
      posix['routines.update']({
        routineId,
        changes: {
          trigger: {
            kind: 'schedule',
            schedule: { kind: 'every', minutes: 60, from: 0, timeZone: 'UTC' },
          },
        },
      }),
    )
  })
})

describe('promptContent', () => {
  const png = Buffer.from('fake image').toString('base64')

  it('keeps texts, images and links', () => {
    expect(
      promptContent([
        { type: 'text', text: 'Look' },
        { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: png } },
        { type: 'ref', ref: { kind: 'link', uri: 'file:///a.ts', name: 'a.ts', extra: 1 } },
      ]),
    ).toEqual([
      { type: 'text', text: 'Look' },
      { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: png } },
      { type: 'ref', ref: { kind: 'link', uri: 'file:///a.ts', name: 'a.ts' } },
    ])
  })

  it('keeps a browser tab and a device the user referenced by their ids and names alone', () => {
    expect(
      promptContent([
        { type: 'text', text: 'Look at @page:t4 on @device:0E02CA7B' },
        { type: 'ref', ref: { kind: 'page', tabId: 't4', name: 'Mail', url: 'x' } },
        { type: 'ref', ref: { kind: 'device', deviceId: 'ios-sim:0E02', name: 'iPhone 17' } },
      ]),
    ).toEqual([
      { type: 'text', text: 'Look at @page:t4 on @device:0E02CA7B' },
      { type: 'ref', ref: { kind: 'page', tabId: 't4', name: 'Mail' } },
      { type: 'ref', ref: { kind: 'device', deviceId: 'ios-sim:0E02', name: 'iPhone 17' } },
    ])
    rejects(() =>
      promptContent([
        { type: 'text', text: 'x' },
        { type: 'ref', ref: { kind: 'page', name: 'x' } },
      ]),
    )
  })

  it('keeps a terminal the user referenced by its id and name alone', () => {
    expect(
      promptContent([
        { type: 'text', text: 'Carry on in @terminal:3fa2c1d0' },
        { type: 'ref', ref: { kind: 'terminal', terminalId: 't-1', name: 'pnpm dev', run: 'x' } },
      ]),
    ).toEqual([
      { type: 'text', text: 'Carry on in @terminal:3fa2c1d0' },
      { type: 'ref', ref: { kind: 'terminal', terminalId: 't-1', name: 'pnpm dev' } },
    ])
    rejects(() =>
      promptContent([
        { type: 'text', text: 'x' },
        { type: 'ref', ref: { kind: 'terminal', terminalId: 't-1', name: 'n'.repeat(257) } },
      ]),
    )
    rejects(() =>
      promptContent([
        { type: 'text', text: 'x' },
        { type: 'ref', ref: { kind: 'terminal', name: 'zsh' } },
      ]),
    )
  })

  it('rejects empty prompts and content the agent cannot take', () => {
    rejects(() => promptContent([]))
    rejects(() => promptContent([{ type: 'text', text: '   ' }]))
    rejects(() => promptContent('hello'))
    rejects(() => promptContent([{ type: 'audio' }]))
    rejects(() => promptContent([{ type: 'ref', ref: { kind: 'unsupported', label: 'x' } }]))
    rejects(() =>
      promptContent([{ type: 'ref', ref: { kind: 'image', mimeType: 'text/html', data: png } }]),
    )
    rejects(() =>
      promptContent([{ type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: '<>' } }]),
    )
  })

  it('limits the prompt to 20 MB in all', () => {
    const half = 'a'.repeat(10 * 1024 * 1024)
    expect(promptContent([{ type: 'text', text: half }])).toHaveLength(1)
    rejects(() =>
      promptContent([
        { type: 'text', text: half },
        { type: 'text', text: half },
        { type: 'text', text: 'one more byte' },
      ]),
    )
    // 按 UTF-8 字节数统计，而非按字符数统计。
    rejects(() => promptContent([{ type: 'text', text: '\u00e9'.repeat(10 * 1024 * 1024 + 1) }]))
  })
})

describe('attachments', () => {
  const ref = (id: string, extra: Record<string, unknown> = {}) => ({
    type: 'ref',
    ref: { kind: 'attachment', attachment: { id, ...extra } },
  })

  it('reads only the id of an attachment ref', () => {
    const [item] = promptContent([ref('a1', { name: 'secret.png', uri: 'file:///etc/passwd' })])
    expect(item).toEqual({
      type: 'ref',
      ref: {
        kind: 'attachment',
        attachment: {
          id: 'a1',
          type: 'image',
          name: '',
          uri: null,
          mimeType: null,
          size: null,
          sent: null,
          thumb: null,
          blob: null,
        },
      },
    })
    // A message of attachments alone can be sent.
    expect(promptContent([ref('a1'), ref('a2')])).toHaveLength(2)
    rejects(() => promptContent([{ type: 'ref', ref: { kind: 'attachment' } }]))
    rejects(() => promptContent([ref('')]))
  })

  it('takes at most 20 attachments in a prompt', () => {
    const refs = Array.from({ length: 20 }, (_, i) => ref(`a${i}`))
    expect(promptContent(refs)).toHaveLength(20)
    rejects(() => promptContent([...refs, ref('a20')]))
  })

  it('checks what attachments.add is handed', () => {
    const bytes = new Uint8Array([1, 2, 3]).buffer
    const source = { bytes, mimeType: 'image/png', name: 'Image 1' }
    const thumb = 'data:image/webp;base64,AAAA'
    expect(posix['attachments.add']({ source: { ...source, path: '/x' }, thumb })).toEqual({
      source,
      thumb,
    })
    expect(posix['attachments.add']({ source, thumb: null })).toEqual({ source, thumb: null })
    rejects(() => posix['attachments.add']({ source: { ...source, bytes: [1, 2, 3] }, thumb }))
    rejects(() => posix['attachments.add']({ source: { ...source, bytes: new ArrayBuffer(0) } }))
    rejects(() =>
      posix['attachments.add']({
        source: { ...source, bytes: new ArrayBuffer(20 * 1024 * 1024 + 1) },
        thumb,
      }),
    )
    rejects(() => posix['attachments.add']({ source, thumb: 'https://example.com/t.png' }))
    rejects(() => posix['attachments.add']({ source, thumb: 'data:image/svg+xml;base64,AAAA' }))
    rejects(() =>
      posix['attachments.add']({ source, thumb: `data:image/webp;base64,${'A'.repeat(300_000)}` }),
    )
  })

  it('takes a grant by its id alone, never a path', () => {
    const thumb = 'data:image/webp;base64,AAAA'
    expect(
      posix['attachments.add']({ source: { grantId: 'g1', path: '/etc/passwd' }, thumb: null }),
    ).toEqual({ source: { grantId: 'g1' }, thumb: null })
    expect(
      posix['attachments.add']({
        source: { grantId: 'g1', bytes: new Uint8Array([1]).buffer },
        thumb,
      }),
    ).toEqual({ source: { grantId: 'g1' }, thumb })
    rejects(() => posix['attachments.add']({ source: { grantId: 7 }, thumb: null }))
    rejects(() => posix['attachments.add']({ source: { path: '/etc/passwd' }, thumb: null }))
  })

  it('takes a mention as a path relative to an absolute project path', () => {
    const source = { projectPath: '/work/app', path: 'src/a.ts' }
    expect(posix['attachments.add']({ source, thumb: null })).toEqual({ source, thumb: null })
    expect(
      posix['attachments.add']({
        source: { ...source, bytes: new Uint8Array([1]).buffer },
        thumb: null,
      }),
    ).toEqual({ source, thumb: null })
    rejects(() =>
      posix['attachments.add']({ source: { ...source, path: '/etc/passwd' }, thumb: null }),
    )
    rejects(() =>
      posix['attachments.add']({ source: { ...source, projectPath: 'app' }, thumb: null }),
    )
    rejects(() => posix['attachments.add']({ source: { projectPath: '/work/app' }, thumb: null }))
  })

  it('takes a host folder attachment only as an absolute path matching the host platform', () => {
    expect(
      posix['attachments.add']({
        source: { folderPath: '/data/shared', path: '/etc/passwd' },
        thumb: null,
      }),
    ).toEqual({ source: { folderPath: '/data/shared' }, thumb: null })
    expect(
      windows['attachments.add']({ source: { folderPath: 'D:\\Datasets\\exp1' }, thumb: null }),
    ).toEqual({ source: { folderPath: 'D:\\Datasets\\exp1' }, thumb: null })
    expect(
      windows['attachments.add']({
        source: { folderPath: '\\\\server\\share\\data' },
        thumb: null,
      }),
    ).toEqual({ source: { folderPath: '\\\\server\\share\\data' }, thumb: null })

    // Reject relative paths, home shorthand, NUL bytes, and wrong-platform paths.
    rejects(() => posix['attachments.add']({ source: { folderPath: 'data/shared' }, thumb: null }))
    rejects(() => posix['attachments.add']({ source: { folderPath: '../secret' }, thumb: null }))
    rejects(() => posix['attachments.add']({ source: { folderPath: '~/data' }, thumb: null }))
    rejects(() => posix['attachments.add']({ source: { folderPath: '/data/\0bad' }, thumb: null }))
    rejects(() =>
      posix['attachments.add']({ source: { folderPath: 'C:\\Users\\dev' }, thumb: null }),
    )
    rejects(() =>
      windows['attachments.add']({ source: { folderPath: '/Users/dev/Desktop' }, thumb: null }),
    )
    rejects(() =>
      windows['attachments.add']({ source: { folderPath: '\\Users\\dev' }, thumb: null }),
    )
  })

  it('takes a host file attachment only as an absolute path matching the host platform', () => {
    const thumb = 'data:image/webp;base64,AAAA'
    expect(
      posix['attachments.add']({
        source: { filePath: '/data/shared/notes.md', path: '/etc/passwd' },
        thumb: null,
      }),
    ).toEqual({ source: { filePath: '/data/shared/notes.md' }, thumb: null })
    expect(
      posix['attachments.add']({
        source: { filePath: '/data/shared/photo.png' },
        thumb,
      }),
    ).toEqual({ source: { filePath: '/data/shared/photo.png' }, thumb })
    expect(
      windows['attachments.add']({
        source: { filePath: 'D:\\Datasets\\exp1\\log.txt' },
        thumb: null,
      }),
    ).toEqual({ source: { filePath: 'D:\\Datasets\\exp1\\log.txt' }, thumb: null })
    expect(
      windows['attachments.add']({
        source: { filePath: '\\\\server\\share\\data\\report.pdf' },
        thumb: null,
      }),
    ).toEqual({ source: { filePath: '\\\\server\\share\\data\\report.pdf' }, thumb: null })

    // Reject relative paths, home shorthand, NUL bytes, wrong-platform paths, and bad thumbs.
    rejects(() => posix['attachments.add']({ source: { filePath: 'data/notes.md' }, thumb: null }))
    rejects(() => posix['attachments.add']({ source: { filePath: '../secret.txt' }, thumb: null }))
    rejects(() => posix['attachments.add']({ source: { filePath: '~/notes.md' }, thumb: null }))
    rejects(() =>
      posix['attachments.add']({ source: { filePath: '/data/\0bad.txt' }, thumb: null }),
    )
    rejects(() =>
      posix['attachments.add']({ source: { filePath: 'C:\\Users\\dev\\a.txt' }, thumb: null }),
    )
    rejects(() =>
      windows['attachments.add']({ source: { filePath: '/Users/dev/a.txt' }, thumb: null }),
    )
    rejects(() =>
      windows['attachments.add']({ source: { filePath: '\\Users\\dev\\a.txt' }, thumb: null }),
    )
    rejects(() =>
      posix['attachments.add']({
        source: { filePath: '/data/photo.png' },
        thumb: 'https://example.com/t.png',
      }),
    )
    rejects(() =>
      posix['attachments.add']({
        source: { filePath: '/data/photo.png' },
        thumb: 'data:image/svg+xml;base64,AAAA',
      }),
    )
  })

  it('checks what attachments.update is handed', () => {
    const bytes = new Uint8Array([1, 2, 3]).buffer
    const thumb = 'data:image/webp;base64,AAAA'
    expect(posix['attachments.update']({ id: 'a1', thumb, scaled: null })).toEqual({
      id: 'a1',
      thumb,
      scaled: null,
    })
    expect(
      posix['attachments.update']({
        id: 'a1',
        thumb: null,
        scaled: { bytes, mimeType: 'image/jpeg', path: '/x' },
      }),
    ).toEqual({ id: 'a1', thumb: null, scaled: { bytes, mimeType: 'image/jpeg' } })
    rejects(() => posix['attachments.update']({ id: 'a1', thumb }))
    rejects(() => posix['attachments.update']({ id: 'a1', thumb: 'x', scaled: null }))
    rejects(() =>
      posix['attachments.update']({
        id: 'a1',
        thumb,
        scaled: { bytes: [1], mimeType: 'image/png' },
      }),
    )
    rejects(() =>
      posix['attachments.update']({
        id: 'a1',
        thumb,
        scaled: { bytes: new ArrayBuffer(20 * 1024 * 1024 + 1), mimeType: 'image/png' },
      }),
    )
  })

  it('reads a sent blob only by its SHA-256', () => {
    const hash = 'ab'.repeat(32)
    expect(posix['sessions.blob']({ sessionId: 's', hash })).toEqual({ sessionId: 's', hash })
    rejects(() => posix['sessions.blob']({ sessionId: 's', hash: '../../etc/passwd' }))
    rejects(() => posix['sessions.blob']({ sessionId: 's', hash: hash.toUpperCase() }))
    rejects(() => posix['sessions.blob']({ hash }))
    const url = 'https://example.com/a.png'
    const image = (ask: unknown) => posix['links.image']({ sessionId: 's', url, ask })
    expect(image({ how: 'click', sites: ['x.com'] })).toEqual({
      sessionId: 's',
      url,
      ask: { how: 'click' },
    })
    expect(image({ how: 'trusted', sites: ['x.com'] }).ask).toEqual({
      how: 'trusted',
      sites: ['x.com'],
    })
    for (const ask of [
      undefined,
      {},
      { how: 'any' },
      { how: 'trusted' },
      { how: 'trusted', sites: ['https://x.com'] },
      { how: 'trusted', sites: ['*.x.com'] },
      { how: 'trusted', sites: Array.from({ length: 501 }, (_, i) => `a${i}.com`) },
    ]) {
      rejects(() => image(ask))
    }
    rejects(() => posix['links.image']({ url, ask: { how: 'click' } }))
    expect(posix['sessions.entry']({ sessionId: 's', entryId: 'toolu_1', more: 1 })).toEqual({
      sessionId: 's',
      entryId: 'toolu_1',
    })
    rejects(() => posix['sessions.entry']({ sessionId: 's' }))
    rejects(() => posix['sessions.entry']({ sessionId: 's', entryId: 'x'.repeat(1025) }))
    expect(posix['sessions.requests']({ sessionId: 's', more: 1 })).toEqual({ sessionId: 's' })
    rejects(() => posix['sessions.requests']({}))
    expect(posix['attachments.read']({ id: 'a1', more: 1 })).toEqual({ id: 'a1' })
    rejects(() => posix['attachments.remove']({}))
    expect(posix['attachments.held']({ ids: ['a1', 'a2'] })).toEqual({ ids: ['a1', 'a2'] })
    rejects(() => posix['attachments.held']({ ids: 'a1' }))
    rejects(() => posix['attachments.held']({ ids: ['a1', ''] }))
  })
})

describe('requests about inactive sessions', () => {
  const requests = createValidators('darwin')

  it('counts only for the offered days', () => {
    expect(requests['sessions.countInactive']({ days: 30, extra: 1 })).toEqual({ days: 30 })
    for (const days of [undefined, null, 0, 8, '7']) {
      expect(() => requests['sessions.countInactive']({ days })).toThrow()
    }
  })

  it('takes a list of ids as the damaged files the user was told of', () => {
    const unreadable = requests['sessions.unreadable']
    expect(unreadable({})).toEqual({})
    expect(unreadable({ seen: ['a'], extra: 1 })).toEqual({ seen: ['a'] })
    for (const seen of [
      'a',
      [1],
      [''],
      ['a'.repeat(301)],
      Array.from({ length: 101 }, () => 'a'),
    ]) {
      expect(() => unreadable({ seen })).toThrow()
    }
  })

  it('takes a list of session ids as the drafts', () => {
    const report = requests['sessions.reportDrafts']
    expect(report({ sessionIds: ['a', 'b'], extra: 1 })).toEqual({ sessionIds: ['a', 'b'] })
    expect(report({ sessionIds: [] })).toEqual({ sessionIds: [] })
    for (const sessionIds of [
      undefined,
      'a',
      [1],
      [''],
      Array.from({ length: 10_001 }, () => 'a'),
    ]) {
      expect(() => report({ sessionIds })).toThrow()
    }
  })
})

describe('attaching a session while the user types', () => {
  it('takes the session id alone, so nothing can be sent with it', () => {
    expect(posix['sessions.attachEarly']({ sessionId: 's', content: [] })).toEqual({
      sessionId: 's',
    })
    rejects(() => posix['sessions.attachEarly']({}))
    rejects(() => posix['sessions.attachEarly']({ sessionId: 1 }))
    rejects(() => posix['sessions.attachEarly']({ sessionId: 'x'.repeat(257) }))
  })
})

describe('comment and direct edit requests', () => {
  const id = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
  const anchor = {
    version: 2,
    path: 'index.html',
    page: { number: 1, name: 'General' },
    offset: 10,
    tag: 'button',
    text: 'Save',
    missing: true,
  }

  it('takes an anchor as the page reported it, never already missing', () => {
    expect(posix['artifacts.comment']({ id, anchor, body: 'Hi' })).toEqual({
      id,
      anchor: { ...anchor, missing: false },
      body: 'Hi',
    })
    rejects(() =>
      posix['artifacts.comment']({ id, anchor: { ...anchor, path: 'a.css' }, body: 'x' }),
    )
    rejects(() =>
      posix['artifacts.comment']({ id, anchor: { ...anchor, path: '../a.html' }, body: 'x' }),
    )
    rejects(() => posix['artifacts.comment']({ id, anchor: { ...anchor, tag: '<b>' }, body: 'x' }))
    rejects(() =>
      posix['artifacts.comment']({ id, anchor: { ...anchor, text: 'x'.repeat(121) }, body: 'x' }),
    )
    rejects(() => posix['artifacts.comment']({ id, anchor, body: '  ' }))
    const nodes = { page: 'refund', ids: ['pay', '\u68c0\u67e5'] }
    expect(
      posix['artifacts.comment']({ id, anchor: { ...anchor, nodes }, body: 'Hi' }).anchor.nodes,
    ).toEqual(nodes)
    for (const bad of [
      null,
      { page: 'a b', ids: ['pay'] },
      { page: 'refund', ids: [] },
      { page: 'refund', ids: ['pay', 'pay'] },
      { page: 'refund', ids: ['<b>'] },
      { page: 'refund', ids: Array.from({ length: 51 }, (_, i) => `n${i}`) },
    ]) {
      rejects(() =>
        posix['artifacts.comment']({ id, anchor: { ...anchor, nodes: bad }, body: 'x' }),
      )
    }
  })

  it("takes an anchor on a document's block in its Markdown, and no other Markdown file", () => {
    const block = { ...anchor, path: 'document.md', page: null, tag: 'p', text: 'Between' }
    expect(posix['artifacts.comment']({ id, anchor: block, body: 'Hi' })).toEqual({
      id,
      anchor: { ...block, missing: false },
      body: 'Hi',
    })
    rejects(() =>
      posix['artifacts.comment']({ id, anchor: { ...block, path: 'notes.md' }, body: 'x' }),
    )
  })

  it('pins a thread again only to an anchor as the page reported it', () => {
    const threadId = 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
    expect(posix['artifacts.repin']({ id, threadId, anchor })).toEqual({
      id,
      threadId,
      anchor: { ...anchor, missing: false },
    })
    rejects(() => posix['artifacts.repin']({ id, threadId: 'thr_x', anchor }))
    rejects(() =>
      posix['artifacts.repin']({ id, threadId, anchor: { ...anchor, path: '../a.html' } }),
    )
  })

  it('validates artifact and thread ids when deleting a comment thread', () => {
    const threadId = 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
    expect(posix['artifacts.deleteComment']({ id, threadId })).toEqual({ id, threadId })
    rejects(() => posix['artifacts.deleteComment']({ id: 'art_bad', threadId }))
    rejects(() => posix['artifacts.deleteComment']({ id, threadId: 'thr_bad' }))
    rejects(() => posix['artifacts.deleteComment']({ id }))
  })

  it('validates artifact id, thread id, and comment index when deleting a single unsent comment', () => {
    const threadId = 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
    expect(posix['artifacts.deleteCommentMessage']({ id, threadId, commentN: 0 })).toEqual({
      id,
      threadId,
      commentN: 0,
    })
    expect(posix['artifacts.deleteCommentMessage']({ id, threadId, commentN: 5 })).toEqual({
      id,
      threadId,
      commentN: 5,
    })
    rejects(() => posix['artifacts.deleteCommentMessage']({ id: 'art_bad', threadId, commentN: 0 }))
    rejects(() => posix['artifacts.deleteCommentMessage']({ id, threadId: 'thr_bad', commentN: 0 }))
    rejects(() => posix['artifacts.deleteCommentMessage']({ id, threadId, commentN: -1 }))
    rejects(() => posix['artifacts.deleteCommentMessage']({ id, threadId, commentN: 1.5 }))
    rejects(() => posix['artifacts.deleteCommentMessage']({ id, threadId, commentN: '0' }))
    rejects(() => posix['artifacts.deleteCommentMessage']({ id, threadId }))
  })

  it('takes an edit of the editable properties only, to values that stay in the attribute', () => {
    const edit = { id, baseVersion: 3, path: 'index.html', offset: 0, text: null }
    expect(posix['artifacts.editElement']({ ...edit, style: { color: '#ffffff' } })).toEqual({
      ...edit,
      style: { color: '#ffffff' },
    })
    rejects(() => posix['artifacts.editElement']({ ...edit, style: { color: 'red;x:y' } }))
    rejects(() => posix['artifacts.editElement']({ ...edit, style: { position: 'fixed' } }))
    rejects(() => posix['artifacts.editElement']({ ...edit, style: null }))
    rejects(() => posix['artifacts.editElement']({ ...edit, style: null, text: 5 }))
    rejects(() => posix['artifacts.editElement']({ ...edit, offset: -1, style: null, text: 'x' }))
    rejects(() => posix['artifacts.markSent']({ id, threadIds: ['nope'], sessionId: 's' }))
    const t1 = 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
    const t2 = 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D4'
    expect(
      posix['artifacts.markSent']({
        id,
        threadIds: [t1],
        sessionId: 's',
        sentComments: [{ threadId: t1, comments: [{ n: 0, createdAt: 123 }, { n: 2 }] }],
      }),
    ).toEqual({
      id,
      threadIds: [t1],
      sessionId: 's',
      sentComments: [{ threadId: t1, comments: [{ n: 0, createdAt: 123 }, { n: 2 }] }],
    })
    expect(
      posix['artifacts.markSent']({
        id,
        threadIds: [t1],
        sessionId: 's',
        sentComments: [{ threadId: t1, comments: [] }],
      }),
    ).toEqual({
      id,
      threadIds: [t1],
      sessionId: 's',
      sentComments: [{ threadId: t1, comments: [] }],
    })
    // Rejects unknown threadIds, duplicates, or malformed indices in sentComments.
    rejects(() =>
      posix['artifacts.markSent']({
        id,
        threadIds: [t1],
        sessionId: 's',
        sentComments: [{ threadId: t2, comments: [] }],
      }),
    )
    rejects(() =>
      posix['artifacts.markSent']({
        id,
        threadIds: [t1],
        sessionId: 's',
        sentComments: [
          { threadId: t1, comments: [] },
          { threadId: t1, comments: [] },
        ],
      }),
    )
    rejects(() =>
      posix['artifacts.markSent']({
        id,
        threadIds: [t1],
        sessionId: 's',
        sentComments: [{ threadId: t1, comments: [{ n: -1 }] }],
      }),
    )
    rejects(() =>
      posix['artifacts.markSent']({
        id,
        threadIds: [t1],
        sessionId: 's',
        sentComments: [{ threadId: t1, comments: [{ n: 0, createdAt: 1.5 }] }],
      }),
    )

    // Validates comment batch RPCs and normalized point/area/quote anchors.
    const bat = 'bat_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
    expect(posix['artifacts.commentBatches']({ id })).toEqual({ id })
    expect(
      posix['artifacts.startCommentBatch']({
        id,
        threadIds: [t1],
        sessionId: 's',
        note: 'Keep layout tight',
        batchId: bat,
      }),
    ).toEqual({
      id,
      threadIds: [t1],
      sessionId: 's',
      note: 'Keep layout tight',
      batchId: bat,
    })
    rejects(() =>
      posix['artifacts.startCommentBatch']({
        id,
        threadIds: [t1],
        sessionId: 's',
        batchId: 'bad',
      }),
    )
    expect(posix['artifacts.stopCommentBatch']({ id, batchId: bat })).toEqual({ id, batchId: bat })
    expect(
      posix['artifacts.reconcileCommentBatch']({ id, batchId: bat, requestId: 'req-1' }),
    ).toEqual({ id, batchId: bat, requestId: 'req-1' })
    expect(posix['artifacts.dismissCommentBatch']({ id, batchId: bat })).toEqual({
      id,
      batchId: bat,
    })
    expect(
      posix['artifacts.editCommentMessage']({ id, threadId: t1, commentN: 0, body: 'Reworded' }),
    ).toEqual({ id, threadId: t1, commentN: 0, body: 'Reworded' })
    rejects(() =>
      posix['artifacts.editCommentMessage']({ id, threadId: t1, commentN: -1, body: 'x' }),
    )
    expect(
      posix['artifacts.comment']({
        id,
        anchor: {
          version: 1,
          path: 'index.html',
          page: null,
          offset: 0,
          tag: 'p',
          text: 'Hi',
          missing: false,
          point: { x: 0.25, y: 0.75 },
          area: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
          quote: 'Hi',
        },
        body: 'Note',
      }),
    ).toMatchObject({
      anchor: {
        point: { x: 0.25, y: 0.75 },
        area: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
        quote: 'Hi',
      },
    })
    rejects(() =>
      posix['artifacts.comment']({
        id,
        anchor: {
          version: 1,
          path: 'index.html',
          page: null,
          offset: 0,
          tag: 'p',
          text: 'Hi',
          missing: false,
          point: { x: 2, y: 0.5 },
        },
        body: 'Bad point',
      }),
    )
  })

  it('takes a seen version and the versions to compare as version numbers only', () => {
    expect(posix['artifacts.seen']({ id, version: 4 })).toEqual({ id, version: 4 })
    rejects(() => posix['artifacts.seen']({ id, version: 0 }))
    rejects(() => posix['artifacts.seen']({ id, version: 1.5 }))
    rejects(() => posix['artifacts.seen']({ id: 'art_x', version: 1 }))
    expect(posix['artifacts.changes']({ id, from: 3, to: 1 })).toEqual({ id, from: 3, to: 1 })
    rejects(() => posix['artifacts.changes']({ id, from: 2, to: 2 }))
  })

  it('takes a kept position only as a place in an artifact', () => {
    expect(posix['artifacts.position']({ id })).toEqual({ id })
    rejects(() => posix['artifacts.position']({ id: 'art_x' }))
    const position = { place: { kind: 'file', path: 'faq.html' }, camera: null }
    expect(posix['artifacts.keepPosition']({ id, position })).toEqual({ id, position })
    rejects(() =>
      posix['artifacts.keepPosition']({
        id,
        position: { place: { kind: 'file', path: '../../etc/x.html' }, camera: null },
      }),
    )
    rejects(() =>
      posix['artifacts.keepPosition']({
        id,
        position: { place: { kind: 'file', path: 'imgs/a.png' }, camera: null },
      }),
    )
    rejects(() =>
      posix['artifacts.keepPosition']({
        id,
        position: { place: { kind: 'file', path: 'css/app.css' }, camera: null },
      }),
    )
    rejects(() => posix['artifacts.keepPosition']({ id, position: { place: null, camera: null } }))
  })

  it('takes a usage summary by hour of the day only over zones that cover it', () => {
    const base = { dayStarts: [0, 900_000], from: 0, to: 900_000, scope: 'computer' }
    expect(posix['usage.summary'](base)).toEqual(base)
    const zones = [
      { from: 0, offset: -240 },
      { from: 900_000 * 4, offset: -300 },
    ]
    const clock = { from: 0, to: 900_000 * 8, zones }
    expect(posix['usage.summary']({ ...base, clock })).toEqual({ ...base, clock })
    const summary = (patch: object) => () =>
      posix['usage.summary']({ ...base, clock: { ...clock, ...patch } })
    rejects(summary({ zones: [] }))
    rejects(
      summary({ zones: Array.from({ length: 257 }, (_, i) => ({ from: i * 900_000, offset: 0 })) }),
    )
    rejects(summary({ zones: [{ from: 0, offset: 7 }] }))
    rejects(summary({ zones: [{ from: 0, offset: 900 }] }))
    rejects(summary({ zones: [{ from: 0, offset: -735 }] }))
    rejects(summary({ zones: [{ from: 60_000, offset: 0 }] }))
    rejects(
      summary({
        zones: [
          { from: 0, offset: 0 },
          { from: 0, offset: 60 },
        ],
      }),
    )
    rejects(summary({ from: 900_000, zones: [{ from: 900_000 * 2, offset: 0 }] }))
    rejects(summary({ to: -1 }))
    rejects(() => posix['usage.summary']({ ...base, clock: 'all' }))
    expect(posix['usage.summary']({ ...base, model: 'claude-opus-4-6' })).toEqual({
      ...base,
      model: 'claude-opus-4-6',
    })
    expect(posix['usage.summary']({ ...base, model: '', project: '' })).toEqual({
      ...base,
      model: '',
      project: '',
    })
    expect(posix['usage.summary']({ ...base, project: '/work/kettu' })).toEqual({
      ...base,
      project: '/work/kettu',
    })
    rejects(() => posix['usage.summary']({ ...base, model: 123 }))
    rejects(() => posix['usage.summary']({ ...base, model: 'a'.repeat(513) }))
    rejects(() => posix['usage.summary']({ ...base, model: 'bad\0model' }))
    rejects(() => posix['usage.summary']({ ...base, project: null }))
    rejects(() => posix['usage.summary']({ ...base, project: '/bad\0path' }))
  })
})

describe('surface control requests', () => {
  it('takes Done or Skip on a step card and the time a page was held', () => {
    expect(posix['control.answerAsk']({ sessionId: 's', entryId: 'e:1', outcome: 'done' })).toEqual(
      { sessionId: 's', entryId: 'e:1', outcome: 'done' },
    )
    expect(posix['browser.handedBack']({ sessionId: 's', durationMs: 72_000 })).toEqual({
      sessionId: 's',
      durationMs: 72_000,
    })
    expect(posix['browser.askSettled']({ sessionId: 's', outcome: 'done' })).toEqual({
      sessionId: 's',
      outcome: 'done',
    })
    expect(posix['genui.promote']({ sessionId: 's', entryId: 'e:1' })).toEqual({
      sessionId: 's',
      entryId: 'e:1',
    })
    expect(posix['genui.promote']({ sessionId: 's', entryId: 'e:1', state: { count: 2 } })).toEqual(
      {
        sessionId: 's',
        entryId: 'e:1',
        state: { count: 2 },
      },
    )
    expect(posix['browser.tabs']({ sessionId: 's' })).toEqual({ sessionId: 's' })
    expect(posix['browser.bind']({ sessionId: 's' })).toEqual({ sessionId: 's' })
    expect(
      posix['browser.reportTabs']({
        sessionId: 's',
        tabs: [
          {
            id: 't1',
            url: 'https://example.com/docs',
            title: 'Docs',
            active: true,
            by: 'user',
            allowed: false,
          },
        ],
      }),
    ).toEqual({
      sessionId: 's',
      tabs: [
        {
          id: 't1',
          url: 'https://example.com/docs',
          title: 'Docs',
          active: true,
          by: 'user',
          allowed: false,
        },
      ],
    })
  })

  it('refuses another outcome, a missing entry or a time that is not one', () => {
    rejects(() => posix['control.answerAsk']({ sessionId: 's', entryId: 'e', outcome: 'ended' }))
    rejects(() => posix['control.answerAsk']({ sessionId: 's', outcome: 'done' }))
    rejects(() => posix['browser.handedBack']({ sessionId: 's', durationMs: -1 }))
    rejects(() => posix['browser.handedBack']({ sessionId: 's', durationMs: 1.5 }))
    rejects(() => posix['browser.handedBack']({ durationMs: 10 }))
    rejects(() => posix['browser.askSettled']({ sessionId: 's', outcome: 'ended' }))
    rejects(() => posix['browser.askSettled']({ outcome: 'done' }))
    rejects(() =>
      posix['genui.promote']({ sessionId: 's', entryId: 'e:1', state: { nested: { bad: 1 } } }),
    )
    rejects(() => posix['browser.tabs']({}))
    rejects(() => posix['browser.bind']({}))
    rejects(() => posix['browser.bind']({ sessionId: '' }))
    rejects(() => posix['browser.reportTabs']({ sessionId: 's', tabs: 'nope' }))
    rejects(() =>
      posix['browser.reportTabs']({
        sessionId: 's',
        tabs: [
          {
            id: 't1',
            url: 'javascript:alert(1)',
            title: 'Bad',
            active: true,
            by: 'user',
            allowed: false,
          },
        ],
      }),
    )
    rejects(() =>
      posix['browser.reportTabs']({
        sessionId: 's',
        tabs: [
          { id: 't1', url: null, title: null, active: true, by: 'user', allowed: false },
          { id: 't1', url: null, title: null, active: false, by: 'user', allowed: false },
        ],
      }),
    )
  })
})

describe('computer use requests', () => {
  it('takes an answer to an app card and Stop', () => {
    expect(
      posix['computer.answerApp']({ sessionId: 's', entryId: 'e:1', decision: 'always' }),
    ).toEqual({ sessionId: 's', entryId: 'e:1', decision: 'always' })
    expect(posix['computer.stop']({ sessionId: 's' })).toEqual({ sessionId: 's' })
    expect(posix['computer.declineSetup']({ sessionId: 's', entryId: 'e:2' })).toEqual({
      sessionId: 's',
      entryId: 'e:2',
    })
  })

  it('refuses another answer or a missing session', () => {
    rejects(() =>
      posix['computer.answerApp']({ sessionId: 's', entryId: 'e', decision: 'project' }),
    )
    rejects(() => posix['computer.answerApp']({ entryId: 'e', decision: 'deny' }))
    rejects(() => posix['computer.stop']({}))
    rejects(() => posix['computer.declineSetup']({ sessionId: 's' }))
    rejects(() => posix['computer.declineSetup']({ entryId: 'e:2' }))
    rejects(() => posix['computer.declineSetup']({ sessionId: 's', entryId: 7 }))
  })

  it("takes an answer to a card holding a folder's own MCP servers", () => {
    for (const decision of ['use', 'all', 'skip']) {
      expect(
        posix['sessions.answerProjectMcp']({ sessionId: 's', entryId: 'e:1', decision }),
      ).toEqual({ sessionId: 's', entryId: 'e:1', decision })
    }
    rejects(() =>
      posix['sessions.answerProjectMcp']({ sessionId: 's', entryId: 'e:1', decision: 'timeout' }),
    )
    rejects(() => posix['sessions.answerProjectMcp']({ entryId: 'e:1', decision: 'use' }))
    rejects(() => posix['sessions.answerProjectMcp']({ sessionId: 's', decision: 'use' }))
  })

  it("takes an answer to a card holding a folder's own hooks", () => {
    for (const decision of ['use', 'all', 'skip']) {
      expect(
        posix['sessions.answerProjectHooks']({ sessionId: 's', entryId: 'e:1', decision }),
      ).toEqual({ sessionId: 's', entryId: 'e:1', decision })
    }
    rejects(() =>
      posix['sessions.answerProjectHooks']({ sessionId: 's', entryId: 'e:1', decision: 'timeout' }),
    )
    rejects(() => posix['sessions.answerProjectHooks']({ entryId: 'e:1', decision: 'use' }))
    rejects(() => posix['sessions.answerProjectHooks']({ sessionId: 's', decision: 'use' }))
  })

  it('validates project config consent management and session allow/reload requests', () => {
    expect(posix['projectConfig.consents'](undefined)).toBeUndefined()
    expect(posix['projectConfig.allow']({ folder: '/repo/web-app' })).toEqual({
      folder: '/repo/web-app',
    })
    expect(posix['projectConfig.reset']({ folder: '/repo/web-app' })).toEqual({
      folder: '/repo/web-app',
    })
    expect(posix['sessions.allowProjectConfig']({ sessionId: 's-1' })).toEqual({
      sessionId: 's-1',
    })
    expect(posix['sessions.trustGeminiFolder']({ sessionId: 's-1' })).toEqual({
      sessionId: 's-1',
    })
    expect(
      posix['sessions.trustGeminiFolder']({ sessionId: 's-1', optionId: 'mode', value: 'yolo' }),
    ).toEqual({
      sessionId: 's-1',
      optionId: 'mode',
      value: 'yolo',
    })
    expect(posix['projects.mcp']({ path: '/repo/web-app' })).toEqual({ path: '/repo/web-app' })
    expect(windows['projects.mcp']({ path: 'C:\\repo\\web-app' })).toEqual({
      path: 'C:\\repo\\web-app',
    })
    rejects(() => posix['projects.mcp']({}))
    rejects(() => posix['projects.mcp']({ path: 'relative/path' }))
    rejects(() => posix['projects.mcp']({ path: '/bad\0path' }))
    rejects(() => windows['projects.mcp']({ path: '/posix' }))
    expect(posix['projects.skills']({ path: '/repo/web-app' })).toEqual({ path: '/repo/web-app' })
    rejects(() => posix['projects.skills']({}))
    rejects(() => posix['projects.skills']({ path: 'relative/path' }))
    rejects(() => posix['projects.skills']({ path: '/bad\0path' }))
    for (const method of ['projectConfig.allow', 'projectConfig.reset'] as const) {
      rejects(() => posix[method]({}))
      rejects(() => posix[method]({ folder: '' }))
      rejects(() => posix[method]({ folder: 'relative/path' }))
      rejects(() => posix[method]({ folder: '/bad\0path' }))
    }
    rejects(() => posix['sessions.allowProjectConfig']({}))
    rejects(() => posix['sessions.allowProjectConfig']({ sessionId: '' }))
    rejects(() => posix['sessions.trustGeminiFolder']({}))
    rejects(() => posix['sessions.trustGeminiFolder']({ sessionId: '' }))
    rejects(() => posix['sessions.trustGeminiFolder']({ sessionId: 's-1', optionId: 'mode' }))
    rejects(() => posix['sessions.trustGeminiFolder']({ sessionId: 's-1', value: 'yolo' }))
    rejects(() =>
      posix['sessions.trustGeminiFolder']({ sessionId: 's-1', optionId: 'mode', value: '' }),
    )
  })

  it('takes the screen a git watch belongs to', () => {
    for (const method of ['git.status', 'git.unwatch'] as const) {
      expect(posix[method]({ projectPath: '/p' })).toEqual({ projectPath: '/p' })
      expect(posix[method]({ projectPath: '/p', watcher: 'files', extra: 1 })).toEqual({
        projectPath: '/p',
        watcher: 'files',
      })
      rejects(() => posix[method]({ projectPath: '/p', watcher: '' }))
      rejects(() => posix[method]({ projectPath: '/p', watcher: 7 }))
      rejects(() => posix[method]({ projectPath: '/p', watcher: 'x'.repeat(257) }))
    }
    expect(posix['git.repositories']({ projectPath: '/p', extra: 1 })).toEqual({
      projectPath: '/p',
    })
    expect(
      posix['git.repositories']({ projectPath: '/p', repositories: ['/p/a', '/b', '/b'] }),
    ).toEqual({ projectPath: '/p', repositories: ['/p/a', '/b'] })
    for (const repositories of [[], ['a'], [1], '/p/a', Array(129).fill('/p/a')]) {
      rejects(() => posix['git.repositories']({ projectPath: '/p', repositories }))
    }
    rejects(() => posix['git.repositories']({ projectPath: 'relative' }))
    rejects(() => posix['git.repositories']({}))
    rejects(() => windows['git.repositories']({ projectPath: '/posix' }))
  })

  it('takes only a branch name as the base of a drafted pull request', () => {
    expect(posix['git.pullRequestDraft']({ projectPath: '/p', base: 'main' })).toEqual({
      projectPath: '/p',
      base: 'main',
    })
    expect(posix['git.pullRequestDraft']({ projectPath: '/p', base: 'feat/a-b' }).base).toBe(
      'feat/a-b',
    )
    rejects(() => posix['git.pullRequestDraft']({ projectPath: '/p' }))
    rejects(() => posix['git.pullRequestDraft']({ projectPath: '/p', base: '' }))
    rejects(() => posix['git.pullRequestDraft']({ projectPath: '/p', base: '--output=x' }))
    rejects(() => posix['git.pullRequestDraft']({ projectPath: '/p', base: 'main dev' }))
    rejects(() => posix['git.pullRequestDraft']({ projectPath: 'p', base: 'main' }))
  })

  it('validates git.graph projectPath and bounded integer pagination', () => {
    expect(posix['git.graph']({ projectPath: '/p' })).toEqual({ projectPath: '/p' })
    expect(posix['git.graph']({ projectPath: '/p', limit: 50, skip: 100, extra: true })).toEqual({
      projectPath: '/p',
      limit: 50,
      skip: 100,
    })
    expect(posix['git.graph']({ projectPath: '/p', limit: 1, skip: 0 })).toEqual({
      projectPath: '/p',
      limit: 1,
      skip: 0,
    })
    expect(posix['git.graph']({ projectPath: '/p', limit: 200, skip: 100_000 })).toEqual({
      projectPath: '/p',
      limit: 200,
      skip: 100_000,
    })
    expect(posix['git.graph']({ projectPath: '/p', head: true })).toEqual({
      projectPath: '/p',
      head: true,
    })
    expect(posix['git.graph']({ projectPath: '/p', limit: 40, skip: 20, head: false })).toEqual({
      projectPath: '/p',
      limit: 40,
      skip: 20,
      head: false,
    })
    expect(
      posix['git.graph']({ projectPath: '/p', ref: 'refs/heads/feat/refund', stats: true }),
    ).toEqual({
      projectPath: '/p',
      ref: 'refs/heads/feat/refund',
      stats: true,
    })
    expect(
      posix['git.graph']({ projectPath: '/p', ref: 'refs/remotes/origin/feat/search' }),
    ).toEqual({
      projectPath: '/p',
      ref: 'refs/remotes/origin/feat/search',
    })
    expect(
      posix['git.graph']({ projectPath: '/p', ref: 'refs/tags/v1.1.0', stats: false }),
    ).toEqual({
      projectPath: '/p',
      ref: 'refs/tags/v1.1.0',
      stats: false,
    })
    rejects(() => posix['git.graph']({}))
    rejects(() => posix['git.graph']({ projectPath: 'relative/path' }))
    rejects(() => posix['git.graph']({ projectPath: '/p', limit: 0 }))
    rejects(() => posix['git.graph']({ projectPath: '/p', limit: -5 }))
    rejects(() => posix['git.graph']({ projectPath: '/p', limit: 201 }))
    rejects(() => posix['git.graph']({ projectPath: '/p', limit: 12.5 }))
    rejects(() => posix['git.graph']({ projectPath: '/p', limit: '50' }))
    rejects(() => posix['git.graph']({ projectPath: '/p', skip: -1 }))
    rejects(() => posix['git.graph']({ projectPath: '/p', skip: 100_001 }))
    rejects(() => posix['git.graph']({ projectPath: '/p', skip: 1.5 }))
    rejects(() => posix['git.graph']({ projectPath: '/p', skip: '0' }))
    rejects(() => posix['git.graph']({ projectPath: '/p', head: 'true' }))
    rejects(() => posix['git.graph']({ projectPath: '/p', head: 1 }))
    rejects(() => posix['git.graph']({ projectPath: '/p', ref: '--all' }))
    rejects(() => posix['git.graph']({ projectPath: '/p', ref: 'HEAD' }))
    rejects(() => posix['git.graph']({ projectPath: '/p', ref: 'refs/heads/-flag' }))
    rejects(() => posix['git.graph']({ projectPath: '/p', ref: 'refs/heads/a..b' }))
    rejects(() => posix['git.graph']({ projectPath: '/p', ref: 'refs/remotes/origin' }))
    rejects(() => posix['git.graph']({ projectPath: '/p', ref: 'refs/stash' }))
    rejects(() => posix['git.graph']({ projectPath: '/p', ref: 123 }))
    rejects(() => posix['git.graph']({ projectPath: '/p', stats: 'true' }))

    // Structured commit filter and requestId validation boundaries.
    expect(
      posix['git.graph']({
        projectPath: '/p',
        requestId: 'req-1',
        filter: {
          messages: [' keep ', '-flag'],
          authors: ['Mia Zhou'],
          paths: ['src/orders/*.ts', ':(exclude)foo'],
          text: '--all\tindented',
          since: 1_735_000_000_000,
          until: 1_736_000_000_000,
          ignored: true,
        },
      }),
    ).toEqual({
      projectPath: '/p',
      requestId: 'req-1',
      filter: {
        messages: ['keep', '-flag'],
        authors: ['Mia Zhou'],
        paths: ['src/orders/*.ts', ':(exclude)foo'],
        text: '--all\tindented',
        since: 1_735_000_000_000,
        until: 1_736_000_000_000,
      },
    })
    rejects(() => posix['git.graph']({ projectPath: '/p', filter: 'keep' }))
    rejects(() => posix['git.graph']({ projectPath: '/p', filter: { messages: [''] } }))
    rejects(() => posix['git.graph']({ projectPath: '/p', filter: { messages: ['   '] } }))
    rejects(() => posix['git.graph']({ projectPath: '/p', filter: { messages: ['a\nb'] } }))
    rejects(() => posix['git.graph']({ projectPath: '/p', filter: { messages: ['a\rb'] } }))
    rejects(() => posix['git.graph']({ projectPath: '/p', filter: { messages: ['a\0b'] } }))
    rejects(() =>
      posix['git.graph']({ projectPath: '/p', filter: { messages: ['x'.repeat(257)] } }),
    )
    rejects(() =>
      posix['git.graph']({
        projectPath: '/p',
        filter: { messages: Array.from({ length: 9 }, (_, i) => `m${i}`) },
      }),
    )
    rejects(() => posix['git.graph']({ projectPath: '/p', filter: { authors: ['a\nb'] } }))
    rejects(() => posix['git.graph']({ projectPath: '/p', filter: { paths: ['a\nb'] } }))
    rejects(() => posix['git.graph']({ projectPath: '/p', filter: { text: '' } }))
    rejects(() => posix['git.graph']({ projectPath: '/p', filter: { text: 'a\nb' } }))
    rejects(() => posix['git.graph']({ projectPath: '/p', filter: { text: 'a\0b' } }))
    rejects(() => posix['git.graph']({ projectPath: '/p', filter: { text: 'x'.repeat(257) } }))
    rejects(() => posix['git.graph']({ projectPath: '/p', filter: { since: -1 } }))
    rejects(() => posix['git.graph']({ projectPath: '/p', filter: { until: '2026-01-01' } }))
    rejects(() => posix['git.graph']({ projectPath: '/p', requestId: '' }))
    rejects(() => posix['git.graph']({ projectPath: '/p', requestId: '   ' }))
    rejects(() => posix['git.graph']({ projectPath: '/p', requestId: 'a\0b' }))

    expect(posix['git.cancelGraph']({ projectPath: '/p', requestId: 'req-1' })).toEqual({
      projectPath: '/p',
      requestId: 'req-1',
    })
    rejects(() => posix['git.cancelGraph']({ projectPath: '/p' }))
    rejects(() => posix['git.cancelGraph']({ projectPath: '/p', requestId: '' }))
    rejects(() => posix['git.cancelGraph']({ projectPath: '/p', requestId: '   ' }))
    rejects(() => posix['git.cancelGraph']({ projectPath: 'rel', requestId: 'req-1' }))
  })

  it('validates git.commitAuthorAvatars with bounded commits and non-empty emails', () => {
    const oid = 'a'.repeat(40)
    expect(
      posix['git.commitAuthorAvatars']({
        projectPath: '/p',
        commits: [{ oid, emails: ['  lin@example.com  ', 'mia@example.com'], extra: true }],
        extra: 1,
      }),
    ).toEqual({
      projectPath: '/p',
      commits: [{ oid, emails: ['lin@example.com', 'mia@example.com'] }],
    })
    expect(posix['git.commitAuthorAvatars']({ projectPath: '/p', commits: [] })).toEqual({
      projectPath: '/p',
      commits: [],
    })
    rejects(() => posix['git.commitAuthorAvatars']({ projectPath: 'rel', commits: [] }))
    rejects(() => posix['git.commitAuthorAvatars']({ projectPath: '/p', commits: 'bad' }))
    rejects(() =>
      posix['git.commitAuthorAvatars']({
        projectPath: '/p',
        commits: Array.from({ length: 13 }, () => ({ oid, emails: ['a@b.com'] })),
      }),
    )
    rejects(() =>
      posix['git.commitAuthorAvatars']({
        projectPath: '/p',
        commits: [{ oid: '-flag', emails: ['a@b.com'] }],
      }),
    )
    rejects(() =>
      posix['git.commitAuthorAvatars']({
        projectPath: '/p',
        commits: [{ oid, emails: [] }],
      }),
    )
    rejects(() =>
      posix['git.commitAuthorAvatars']({
        projectPath: '/p',
        commits: [{ oid, emails: ['   '] }],
      }),
    )
  })

  it('takes a merge only with the full commit, target branch and method the user saw', () => {
    const github = 'https://github.com/me/app/pull/39'
    const gitlab = 'https://gitlab.acme.test:8443/acme/sub/app/-/merge_requests/5'
    const merge = {
      projectPath: '/p',
      url: github,
      headOid: 'a'.repeat(40),
      base: 'main',
      method: 'squash',
    }
    expect(posix['git.mergePullRequest']({ ...merge, admin: true })).toEqual(merge)
    expect(posix['git.mergePullRequest']({ ...merge, deleteBranch: true })).toEqual({
      ...merge,
      deleteBranch: true,
    })
    expect(posix['git.mergePullRequest']({ ...merge, deleteBranch: false })).toEqual({
      ...merge,
      deleteBranch: false,
    })
    expect(posix['git.mergePullRequest']({ ...merge, url: gitlab })).toMatchObject({ url: gitlab })
    expect(posix['git.mergeOptions']({ projectPath: '/p', url: gitlab, extra: 1 })).toEqual({
      projectPath: '/p',
      url: gitlab,
    })
    expect(posix['git.checkFailures']({ projectPath: '/p', url: github, extra: 1 })).toEqual({
      projectPath: '/p',
      url: github,
    })
    expect(posix['git.pullRequestFiles']({ projectPath: '/p', url: gitlab, extra: 1 })).toEqual({
      projectPath: '/p',
      url: gitlab,
    })
    expect(
      posix['git.pullRequestDiscussions']({ projectPath: '/p', url: github, extra: 1 }),
    ).toEqual({
      projectPath: '/p',
      url: github,
    })
    expect(
      posix['git.replyPullRequestDiscussion']({
        projectPath: '/p',
        url: github,
        threadId: 'PRRT_kwDO_1==',
        body: 'Fixed now.',
        extra: 1,
      }),
    ).toEqual({
      projectPath: '/p',
      url: github,
      threadId: 'PRRT_kwDO_1==',
      body: 'Fixed now.',
    })
    expect(
      posix['git.resolvePullRequestDiscussion']({
        projectPath: '/p',
        url: gitlab,
        threadId: '6a9c1750b37d513a',
        resolved: true,
        extra: 1,
      }),
    ).toEqual({
      projectPath: '/p',
      url: gitlab,
      threadId: '6a9c1750b37d513a',
      resolved: true,
    })
    for (const change of [
      { headOid: undefined },
      { headOid: 'abcdef1' },
      { base: '-main' },
      { method: 'admin' },
      { method: undefined },
      { deleteBranch: 'yes' },
      { url: 'https://github.com/me/app/issues/39' },
      { url: 'https://github.com/me/app/pull/39/merge?admin=1' },
      { url: 'file:///acme/app/-/merge_requests/5' },
      { projectPath: 'relative' },
    ]) {
      rejects(() => posix['git.mergePullRequest']({ ...merge, ...change }))
    }
    for (const bad of [
      { projectPath: 'relative', url: github },
      { projectPath: '/p', url: 'https://github.com/me/app/issues/39' },
      { projectPath: '/p', url: 'file:///etc/passwd' },
    ]) {
      rejects(() => posix['git.checkFailures'](bad))
      rejects(() => posix['git.pullRequestFiles'](bad))
      rejects(() => posix['git.pullRequestDiscussions'](bad))
    }
    const reply = { projectPath: '/p', url: github, threadId: 'PRRT_1', body: 'ok' }
    for (const bad of [
      { projectPath: 'relative' },
      { url: 'https://github.com/me/app/issues/39' },
      { threadId: '' },
      { threadId: '-f' },
      { threadId: '../escape' },
      { threadId: 'has space' },
      { threadId: 'a'.repeat(129) },
      { body: '' },
      { body: '   \n\t ' },
      { body: 'a\0b' },
      { body: 'x'.repeat(65_537) },
    ]) {
      rejects(() => posix['git.replyPullRequestDiscussion']({ ...reply, ...bad }))
    }
    const resolve = { projectPath: '/p', url: github, threadId: 'PRRT_1', resolved: true }
    for (const bad of [
      { projectPath: 'relative' },
      { url: 'https://github.com/me/app/issues/39' },
      { threadId: '-bad' },
      { threadId: 'a..b' },
      { resolved: 'true' },
      { resolved: undefined },
    ]) {
      rejects(() => posix['git.resolvePullRequestDiscussion']({ ...resolve, ...bad }))
    }
    const baseOid = 'b'.repeat(40)
    expect(
      posix['git.fileDiff']({
        projectPath: '/p',
        path: 'src/a.ts',
        oldPath: null,
        ref: merge.headOid,
        baseRef: baseOid,
      }),
    ).toEqual({
      projectPath: '/p',
      path: 'src/a.ts',
      oldPath: null,
      ref: merge.headOid,
      baseRef: baseOid,
    })
    rejects(() =>
      posix['git.fileDiff']({
        projectPath: '/p',
        path: 'src/a.ts',
        oldPath: null,
        ref: null,
        baseRef: baseOid,
      }),
    )
    rejects(() =>
      posix['git.fileDiff']({
        projectPath: '/p',
        path: 'src/a.ts',
        oldPath: null,
        ref: merge.headOid,
        baseRef: '--cached',
      }),
    )
    rejects(() =>
      posix['git.diffImages']({
        projectPath: '/p',
        path: 'a.png',
        oldPath: null,
        ref: null,
        baseRef: baseOid,
      }),
    )
  })

  it('validates git.pushTags and optional tag names on git.push / git.publishBranch', () => {
    expect(posix['git.pushTags']({ projectPath: '/p', remote: 'origin' })).toEqual({
      projectPath: '/p',
      remote: 'origin',
    })
    expect(
      posix['git.pushTags']({ projectPath: '/p', remote: 'origin', branch: 'main', extra: 1 }),
    ).toEqual({
      projectPath: '/p',
      remote: 'origin',
      branch: 'main',
    })
    rejects(() => posix['git.pushTags']({ projectPath: '/p', remote: '-origin' }))
    rejects(() => posix['git.pushTags']({ projectPath: '/p', remote: 'origin', branch: '-main' }))

    expect(
      posix['git.push']({
        projectPath: '/p',
        remote: 'origin',
        branch: 'main',
        tags: ['v1.0.0', 'v1.0.0', 'release/v1.0.1+build.2'],
      }),
    ).toEqual({
      projectPath: '/p',
      remote: 'origin',
      branch: 'main',
      tags: ['v1.0.0', 'release/v1.0.1+build.2'],
    })
    expect(
      posix['git.publishBranch']({
        projectPath: '/p',
        remote: 'origin',
        tags: ['v2.0.0'],
      }),
    ).toEqual({
      projectPath: '/p',
      remote: 'origin',
      tags: ['v2.0.0'],
    })
    expect(posix['git.push']({ projectPath: '/p', remote: 'origin', branch: 'main' })).toEqual({
      projectPath: '/p',
      remote: 'origin',
      branch: 'main',
    })
    rejects(() =>
      posix['git.push']({
        projectPath: '/p',
        remote: 'origin',
        branch: 'main',
        tags: ['--force'],
      }),
    )
    rejects(() =>
      posix['git.push']({
        projectPath: '/p',
        remote: 'origin',
        branch: 'main',
        tags: ['v1:refs/heads/main'],
      }),
    )
    rejects(() =>
      posix['git.publishBranch']({
        projectPath: '/p',
        remote: 'origin',
        tags: 'v1.0.0',
      }),
    )
    rejects(() =>
      posix['git.publishBranch']({
        projectPath: '/p',
        remote: 'origin',
        tags: Array.from({ length: 201 }, (_, i) => `v1.0.${i}`),
      }),
    )
  })

  it('validates git stash RPCs and rejects option injection or unsafe stash refs', () => {
    expect(posix['git.stashes']({ projectPath: '/p', extra: 1 })).toEqual({ projectPath: '/p' })
    rejects(() => posix['git.stashes']({ projectPath: 'relative' }))
    rejects(() => windows['git.stashes']({ projectPath: '/posix' }))

    expect(posix['git.stashPush']({ projectPath: '/p' })).toEqual({ projectPath: '/p' })
    expect(
      posix['git.stashPush']({
        projectPath: '/p',
        message: '  --keep-dash  ',
        includeUntracked: true,
        extra: 'drop',
      }),
    ).toEqual({
      projectPath: '/p',
      message: '--keep-dash',
      includeUntracked: true,
    })
    expect(posix['git.stashPush']({ projectPath: '/p', message: '   ' })).toEqual({
      projectPath: '/p',
    })
    expect(posix['git.stashPush']({ projectPath: '/p', message: '' })).toEqual({
      projectPath: '/p',
    })
    expect(
      posix['git.stashPush']({
        projectPath: '/p',
        message: 'partial',
        includeUntracked: true,
        paths: ['a.ts', 'src/b.ts'],
      }),
    ).toEqual({
      projectPath: '/p',
      message: 'partial',
      includeUntracked: true,
      paths: ['a.ts', 'src/b.ts'],
    })
    rejects(() => posix['git.stashPush']({ projectPath: '/p', paths: [] }))
    rejects(() => posix['git.stashPush']({ projectPath: '/p', paths: ['../escape'] }))
    rejects(() => posix['git.stashPush']({ projectPath: '/p', paths: ['/abs'] }))
    rejects(() => posix['git.stashPush']({ projectPath: '/p', message: 'a\nb' }))
    rejects(() => posix['git.stashPush']({ projectPath: '/p', message: 'a\rb' }))
    rejects(() => posix['git.stashPush']({ projectPath: '/p', message: 'a\0b' }))
    rejects(() => posix['git.stashPush']({ projectPath: '/p', message: 'x'.repeat(501) }))
    rejects(() => posix['git.stashPush']({ projectPath: '/p', includeUntracked: 'yes' }))

    for (const method of ['git.stashApply', 'git.stashPop', 'git.stashDrop'] as const) {
      expect(posix[method]({ projectPath: '/p', ref: 'stash@{0}', extra: true })).toEqual({
        projectPath: '/p',
        ref: 'stash@{0}',
      })
      expect(posix[method]({ projectPath: '/p', ref: 'stash@{12}' })).toEqual({
        projectPath: '/p',
        ref: 'stash@{12}',
      })
      expect(posix[method]({ projectPath: '/p', ref: 'stash@{0}', oid: 'A'.repeat(40) })).toEqual({
        projectPath: '/p',
        ref: 'stash@{0}',
        oid: 'a'.repeat(40),
      })
      expect(posix[method]({ projectPath: '/p', ref: 'stash@{0}', oid: 'f'.repeat(64) })).toEqual({
        projectPath: '/p',
        ref: 'stash@{0}',
        oid: 'f'.repeat(64),
      })
      rejects(() => posix[method]({ projectPath: '/p', ref: 'stash@{0}', oid: '' }))
      rejects(() => posix[method]({ projectPath: '/p', ref: 'stash@{0}', oid: 'abc1234' }))
      rejects(() => posix[method]({ projectPath: '/p', ref: 'stash@{0}', oid: 'z'.repeat(40) }))
      rejects(() => posix[method]({ projectPath: '/p', ref: 'stash@{0}', oid: '--index' }))
      rejects(() => posix[method]({ projectPath: '/p', ref: 'stash@{0}', oid: 123 }))
      rejects(() => posix[method]({ projectPath: '/p' }))
      rejects(() => posix[method]({ projectPath: '/p', ref: '' }))
      rejects(() => posix[method]({ projectPath: '/p', ref: '--index' }))
      rejects(() => posix[method]({ projectPath: '/p', ref: '-q' }))
      rejects(() => posix[method]({ projectPath: '/p', ref: 'HEAD' }))
      rejects(() => posix[method]({ projectPath: '/p', ref: 'refs/stash' }))
      rejects(() => posix[method]({ projectPath: '/p', ref: 'stash@{-1}' }))
      rejects(() => posix[method]({ projectPath: '/p', ref: 'stash@{01}' }))
      rejects(() => posix[method]({ projectPath: '/p', ref: 'stash@{0}..HEAD' }))
      rejects(() => posix[method]({ projectPath: 'relative', ref: 'stash@{0}' }))
    }
  })

  it('validates commit action RPCs and rejects invalid commit ids, names, messages, and operation kinds', () => {
    const oid = 'a'.repeat(40)
    expect(
      posix['git.createBranch']({
        projectPath: '/p',
        branch: 'feat/from-commit',
        from: oid.slice(0, 7),
        extra: 1,
      }),
    ).toEqual({
      projectPath: '/p',
      branch: 'feat/from-commit',
      from: oid.slice(0, 7),
    })
    expect(
      posix['git.createBranch']({
        projectPath: '/p',
        branch: 'feat/no-switch',
        from: oid,
        checkout: false,
      }),
    ).toEqual({
      projectPath: '/p',
      branch: 'feat/no-switch',
      from: oid,
      checkout: false,
    })
    rejects(() => posix['git.createBranch']({ projectPath: 'relative', branch: 'ok', from: oid }))
    rejects(() => posix['git.createBranch']({ projectPath: '/p', branch: '-flag', from: oid }))
    rejects(() => posix['git.createBranch']({ projectPath: '/p', branch: 'HEAD', from: oid }))
    rejects(() => posix['git.createBranch']({ projectPath: '/p', branch: 'a..b', from: oid }))
    rejects(() => posix['git.createBranch']({ projectPath: '/p', branch: 'ok', from: 'HEAD' }))
    rejects(() => posix['git.createBranch']({ projectPath: '/p', branch: 'ok', from: '--all' }))
    rejects(() => posix['git.createBranch']({ projectPath: '/p', branch: 'ok', from: 'abc' }))
    rejects(() =>
      posix['git.createBranch']({ projectPath: '/p', branch: 'ok', from: oid, checkout: 'no' }),
    )

    expect(posix['git.createTag']({ projectPath: '/p', name: 'v1.2.0', oid })).toEqual({
      projectPath: '/p',
      name: 'v1.2.0',
      oid,
    })
    expect(
      posix['git.createTag']({
        projectPath: '/p',
        name: 'release/v1.2.0',
        oid: oid.slice(0, 8),
        message: '#123 Release\n- line 2',
      }),
    ).toEqual({
      projectPath: '/p',
      name: 'release/v1.2.0',
      oid: oid.slice(0, 8),
      message: '#123 Release\n- line 2',
    })
    expect(posix['git.createTag']({ projectPath: '/p', name: 'v1.2.0', oid, message: '' })).toEqual(
      { projectPath: '/p', name: 'v1.2.0', oid },
    )
    expect(
      posix['git.createTag']({ projectPath: '/p', name: 'v1.2.0', oid, message: '   \n ' }),
    ).toEqual({ projectPath: '/p', name: 'v1.2.0', oid })
    rejects(() => posix['git.createTag']({ projectPath: '/p', name: '-a', oid }))
    rejects(() => posix['git.createTag']({ projectPath: '/p', name: 'v1..2', oid }))
    rejects(() => posix['git.createTag']({ projectPath: '/p', name: 'v1.0.lock', oid }))
    rejects(() => posix['git.createTag']({ projectPath: '/p', name: 'v1.0', oid: 'main' }))
    rejects(() =>
      posix['git.createTag']({ projectPath: '/p', name: 'v1.0', oid, message: 'bad\0nul' }),
    )
    rejects(() =>
      posix['git.createTag']({ projectPath: '/p', name: 'v1.0', oid, message: 'x'.repeat(65_537) }),
    )
    rejects(() => posix['git.createTag']({ projectPath: '/p', name: 'v1.0', oid, message: 123 }))

    for (const method of ['git.cherryPick', 'git.revert'] as const) {
      expect(posix[method]({ projectPath: '/p', oid: oid.slice(0, 7), extra: true })).toEqual({
        projectPath: '/p',
        oid: oid.slice(0, 7),
      })
      expect(posix[method]({ projectPath: '/p', oids: [oid.slice(0, 7), oid] })).toEqual({
        projectPath: '/p',
        oids: [oid.slice(0, 7), oid],
      })
      rejects(() => posix[method]({ projectPath: 'relative', oid }))
      rejects(() => posix[method]({ projectPath: '/p', oid: '' }))
      rejects(() => posix[method]({ projectPath: '/p', oid: '--abort' }))
      rejects(() => posix[method]({ projectPath: '/p', oid: 'HEAD' }))
      rejects(() => posix[method]({ projectPath: '/p', oid: `${oid}..${oid}` }))
      rejects(() => posix[method]({ projectPath: '/p', oid, oids: [oid] }))
      rejects(() => posix[method]({ projectPath: '/p', oids: [] }))
      rejects(() => posix[method]({ projectPath: '/p', oids: ['HEAD'] }))
      rejects(() => posix[method]({ projectPath: '/p', oids: Array(101).fill(oid) }))
    }

    for (const method of ['git.continueOperation', 'git.abortOperation'] as const) {
      expect(posix[method]({ projectPath: '/p', extra: 1 })).toEqual({ projectPath: '/p' })
      expect(posix[method]({ projectPath: '/p', kind: 'cherry-pick' })).toEqual({
        projectPath: '/p',
        kind: 'cherry-pick',
      })
      expect(posix[method]({ projectPath: '/p', kind: 'revert' })).toEqual({
        projectPath: '/p',
        kind: 'revert',
      })
      rejects(() => posix[method]({ projectPath: 'relative' }))
      rejects(() => posix[method]({ projectPath: '/p', kind: 'rebase' }))
      rejects(() => posix[method]({ projectPath: '/p', kind: 'merge' }))
      rejects(() => posix[method]({ projectPath: '/p', kind: '' }))
      rejects(() => posix[method]({ projectPath: '/p', kind: 1 }))
    }

    expect(posix['git.compareWorkingTree']({ projectPath: '/p', oid: oid.slice(0, 7) })).toEqual({
      projectPath: '/p',
      oid: oid.slice(0, 7),
    })
    rejects(() => posix['git.compareWorkingTree']({ projectPath: 'relative', oid }))
    rejects(() => posix['git.compareWorkingTree']({ projectPath: '/p', oid: 'HEAD' }))
    rejects(() => posix['git.compareWorkingTree']({ projectPath: '/p', oid: '--stat' }))

    expect(
      posix['git.compareCommits']({ projectPath: '/p', base: oid.slice(0, 7), head: oid }),
    ).toEqual({
      projectPath: '/p',
      base: oid.slice(0, 7),
      head: oid,
    })
    rejects(() => posix['git.compareCommits']({ projectPath: 'relative', base: oid, head: oid }))
    rejects(() => posix['git.compareCommits']({ projectPath: '/p', base: 'HEAD', head: oid }))
    rejects(() => posix['git.compareCommits']({ projectPath: '/p', base: oid, head: '--all' }))

    for (const method of ['git.fileDiff', 'git.diffImages'] as const) {
      expect(
        posix[method]({
          projectPath: '/p',
          path: 'a.txt',
          oldPath: null,
          ref: oid,
          toWorkingTree: true,
        }),
      ).toEqual({
        projectPath: '/p',
        path: 'a.txt',
        oldPath: null,
        ref: oid,
        toWorkingTree: true,
      })
      rejects(() =>
        posix[method]({
          projectPath: '/p',
          path: 'a.txt',
          oldPath: null,
          ref: null,
          toWorkingTree: true,
        }),
      )
      rejects(() =>
        posix[method]({
          projectPath: '/p',
          path: 'a.txt',
          oldPath: null,
          ref: oid,
          baseRef: oid,
          toWorkingTree: true,
        }),
      )
    }

    expect(
      posix['git.createBranchWorktree']({
        projectPath: '/p',
        branch: 'feat/from-commit',
        from: oid.slice(0, 7),
      }),
    ).toEqual({
      projectPath: '/p',
      branch: 'feat/from-commit',
      from: oid.slice(0, 7),
    })
    rejects(() =>
      posix['git.createBranchWorktree']({
        projectPath: '/p',
        branch: 'feat/from-commit',
        from: '--all',
      }),
    )
  })

  it('validates git.switchBranch options and git.createBranchWorktree parameters (#11087)', () => {
    expect(
      posix['git.switchBranch']({
        projectPath: '/p',
        branch: 'feat/search',
        create: false,
        remote: 'origin',
        remoteBranch: 'feat/search',
        stash: true,
        includeUntracked: true,
        stashMessage: '  before switch  ',
      }),
    ).toEqual({
      projectPath: '/p',
      branch: 'feat/search',
      create: false,
      remote: 'origin',
      remoteBranch: 'feat/search',
      stash: true,
      includeUntracked: true,
      stashMessage: 'before switch',
    })
    expect(
      posix['git.switchBranch']({
        projectPath: '/p',
        branch: 'feat/new',
        create: true,
        bringChanges: false,
      }),
    ).toEqual({
      projectPath: '/p',
      branch: 'feat/new',
      create: true,
      bringChanges: false,
    })
    rejects(() =>
      posix['git.switchBranch']({
        projectPath: '/p',
        branch: 'feat/bad',
        create: true,
        remote: 'origin',
      }),
    )
    rejects(() =>
      posix['git.switchBranch']({
        projectPath: '/p',
        branch: 'feat/bad',
        create: false,
        remoteBranch: 'feat/bad',
      }),
    )
    rejects(() =>
      posix['git.switchBranch']({
        projectPath: '/p',
        branch: 'feat/bad',
        create: false,
        remote: '--upload-pack=bad',
      }),
    )
    rejects(() =>
      posix['git.switchBranch']({
        projectPath: '/p',
        branch: 'feat/bad',
        create: false,
        stashMessage: 'line1\nline2',
      }),
    )

    expect(
      posix['git.createBranchWorktree']({
        projectPath: '/p',
        branch: 'feat/worktree-one',
        bringChanges: true,
        stashMessage: '  move to wt  ',
      }),
    ).toEqual({
      projectPath: '/p',
      branch: 'feat/worktree-one',
      bringChanges: true,
      stashMessage: 'move to wt',
    })
    rejects(() => posix['git.createBranchWorktree']({ projectPath: '/p', branch: '' }))
    rejects(() => posix['git.createBranchWorktree']({ projectPath: '/p', branch: '-bad' }))
    rejects(() => posix['git.createBranchWorktree']({ projectPath: '/p', branch: 'my branch' }))
    rejects(() => posix['git.createBranchWorktree']({ projectPath: '/p', branch: 'a..b' }))
    rejects(() => posix['git.createBranchWorktree']({ projectPath: '/p', branch: 'a'.repeat(101) }))
    rejects(() =>
      posix['git.createBranchWorktree']({
        projectPath: 'relative',
        branch: 'feat/ok',
      }),
    )
    rejects(() =>
      posix['git.createBranchWorktree']({
        projectPath: '/p',
        branch: 'feat/ok',
        stashMessage: 'bad\0msg',
      }),
    )
  })

  it('takes what became of a drafted problem report', () => {
    const sent = { kind: 'sent', reportId: 'R-7K2F' }
    expect(
      posix['sessions.answerReport']({ sessionId: 's', entryId: 'e:1', outcome: sent }),
    ).toEqual({ sessionId: 's', entryId: 'e:1', outcome: sent })
    for (const kind of ['saved', 'skipped']) {
      expect(
        posix['sessions.answerReport']({ sessionId: 's', entryId: 'e:1', outcome: { kind } }),
      ).toEqual({ sessionId: 's', entryId: 'e:1', outcome: { kind } })
    }
    rejects(() =>
      posix['sessions.answerReport']({ sessionId: 's', entryId: 'e:1', outcome: { kind: 'sent' } }),
    )
    rejects(() =>
      posix['sessions.answerReport']({ sessionId: 's', entryId: 'e:1', outcome: 'skipped' }),
    )
    rejects(() =>
      posix['sessions.answerReport']({ sessionId: 's', entryId: 'e:1', outcome: { kind: 'lost' } }),
    )
    rejects(() => posix['sessions.answerReport']({ entryId: 'e:1', outcome: { kind: 'saved' } }))
  })

  it('reads issues only from github.com issue addresses', () => {
    const url = 'https://github.com/KettuAI/Kettu/issues/546'
    expect(posix['git.issue']({ url })).toEqual({ url })
    rejects(() => posix['git.issue']({}))
    rejects(() => posix['git.issue']({ url: 'https://github.com/KettuAI/Kettu/pull/546' }))
    rejects(() => posix['git.issue']({ url: 'http://github.com/KettuAI/Kettu/issues/546' }))
    rejects(() => posix['git.issue']({ url: 'https://github.example.com/a/b/issues/1' }))
    rejects(() => posix['git.issue']({ url: 'https://github.com/a/b/issues/1?x=--repo' }))
    rejects(() => posix['git.issue']({ url: 'https://github.com/a/b/issues/1/../../x' }))
    rejects(() => posix['git.issue']({ url: 'https://github.com/-a/b/issues/1' }))
    rejects(() => posix['git.issue']({ url: 'https://github.com/a/../issues/1' }))
    rejects(() => posix['git.issue']({ url: 'https://github.com/a/b/issues/0' }))
    rejects(() => posix['git.issue']({ url: `${url}\n` }))
  })

  it('reads and comments on conversations only at github.com issue and pull addresses', () => {
    const issue = 'https://github.com/KettuAI/Kettu/issues/546'
    const pull = 'https://github.com/KettuAI/Kettu/pull/546'
    expect(posix['git.referenceThread']({ url: issue })).toEqual({ url: issue })
    expect(posix['git.referenceThread']({ url: pull, fresh: true })).toEqual({
      url: pull,
      fresh: true,
    })
    expect(posix['git.referenceThread']({ url: pull, extra: 1 })).toEqual({ url: pull })
    rejects(() => posix['git.referenceThread']({ url: pull, fresh: 'yes' }))
    const bad = [
      undefined,
      'https://github.com/KettuAI/Kettu/stacks/42',
      'http://github.com/KettuAI/Kettu/issues/546',
      'https://github.example.com/a/b/issues/1',
      'https://github.com/a/b/issues/1?x=--repo',
      'https://github.com/a/b/pull/1/files',
      'https://github.com/a/b/issues/1/../../x',
      'https://github.com/-a/b/issues/1',
      'https://github.com/a/../issues/1',
      'https://github.com/a/b/issues/0',
      'https://github.com/a/b/issues/2147483648',
      `${issue}\n`,
    ]
    for (const url of bad) {
      rejects(() => posix['git.referenceThread']({ url }))
      rejects(() => posix['git.referenceThreadPage']({ url, before: 'Y3Vyc29yOjE=' }))
      rejects(() => posix['git.commentOnReference']({ url, body: 'Thanks', account: 'me' }))
      rejects(() => posix['git.referencePullFiles']({ url }))
      rejects(() => posix['git.referencePullThreads']({ url }))
      rejects(() => posix['git.referencePullChecks']({ url }))
    }
    // A pull request's files and checks are read only at its own address.
    expect(posix['git.referencePullFiles']({ url: pull, fresh: true })).toEqual({
      url: pull,
      fresh: true,
    })
    expect(posix['git.referencePullChecks']({ url: pull, x: 1 })).toEqual({ url: pull })
    rejects(() => posix['git.referencePullFiles']({ url: issue }))
    rejects(() => posix['git.referencePullThreads']({ url: issue }))
    expect(posix['git.referencePullThreads']({ url: pull })).toEqual({ url: pull })
    rejects(() => posix['git.referencePullChecks']({ url: issue }))
    rejects(() => posix['git.referencePullFiles']({ url: pull, fresh: 1 }))
    expect(
      posix['git.referenceThread']({ url: 'https://github.com/a/b/issues/2147483647' }),
    ).toEqual({ url: 'https://github.com/a/b/issues/2147483647' })

    expect(posix['git.referenceThreadPage']({ url: pull, before: 'Y3Vyc29yOjE=' })).toEqual({
      url: pull,
      before: 'Y3Vyc29yOjE=',
    })
    for (const before of [undefined, '', 'a b', '--jq', `${'a'.repeat(201)}`, 'x\ny', 7]) {
      rejects(() => posix['git.referenceThreadPage']({ url: pull, before }))
    }

    const a = { account: 'octo-cat' }
    expect(posix['git.commentOnReference']({ url: issue, body: 'Looks good', x: 1, ...a })).toEqual(
      { url: issue, body: 'Looks good', ...a },
    )
    expect(
      posix['git.commentOnReference']({ url: issue, body: '--body-file=/etc/passwd', ...a }),
    ).toEqual({ url: issue, body: '--body-file=/etc/passwd', ...a })
    for (const body of [undefined, '', '   \n\t', 'a\u0000b', 'a'.repeat(65_537), 3]) {
      rejects(() => posix['git.commentOnReference']({ url: issue, body, ...a }))
    }
    expect(posix['git.commentOnReference']({ url: issue, body: 'a'.repeat(65_536), ...a })).toEqual(
      { url: issue, body: 'a'.repeat(65_536), ...a },
    )
    // A comment always names the account it must go up as, a GitHub login that no flag can be.
    for (const account of [undefined, '', '-x', '--hostname', 'a b', '../x', 'a'.repeat(101), 3]) {
      rejects(() => posix['git.commentOnReference']({ url: issue, body: 'Hi', account }))
    }

    // A reply goes only to a thread id at a pull request's own address, as a named account.
    const reply = { url: pull, threadId: 'PRRT_kwDOAbc-12_3', body: 'On it', account: 'octo-cat' }
    expect(posix['git.replyToReferenceThread']({ ...reply, x: 1, fresh: true })).toEqual(reply)
    expect(
      posix['git.replyToReferenceThread']({ ...reply, body: '--body-file=/etc/passwd' }),
    ).toEqual({ ...reply, body: '--body-file=/etc/passwd' })
    for (const url of [...bad, issue]) {
      rejects(() => posix['git.replyToReferenceThread']({ ...reply, url }))
    }
    for (const threadId of [
      undefined,
      '',
      '-x',
      '--input=/etc/passwd',
      'a b',
      'a\nb',
      'a'.repeat(201),
      3,
    ]) {
      rejects(() => posix['git.replyToReferenceThread']({ ...reply, threadId }))
    }
    for (const body of [undefined, '', '   \n\t', 'a\u0000b', 'a'.repeat(65_537), 3]) {
      rejects(() => posix['git.replyToReferenceThread']({ ...reply, body }))
    }
    for (const account of [undefined, '', '-x', '--hostname', 'a b', 3]) {
      rejects(() => posix['git.replyToReferenceThread']({ ...reply, account }))
    }
  })

  it('reads pull request stacks only from github.com stack addresses', () => {
    const url = 'https://github.com/KettuAI/Kettu/stacks/42'
    expect(posix['git.stack']({ url })).toEqual({ url })
    expect(posix['git.stack']({ url, fresh: true })).toEqual({ url, fresh: true })
    rejects(() => posix['git.stack']({}))
    rejects(() => posix['git.stack']({ url, fresh: 'yes' }))
    rejects(() => posix['git.stack']({ url: 'https://github.com/KettuAI/Kettu/pull/42' }))
    rejects(() => posix['git.stack']({ url: 'https://github.com/KettuAI/Kettu/issues/42' }))
    rejects(() => posix['git.stack']({ url: 'http://github.com/KettuAI/Kettu/stacks/42' }))
    rejects(() => posix['git.stack']({ url: 'https://github.example.com/a/b/stacks/1' }))
    rejects(() => posix['git.stack']({ url: 'https://github.com/a/b/stacks/1?x=--repo' }))
    rejects(() => posix['git.stack']({ url: 'https://github.com/a/b/stacks/0' }))
    rejects(() => posix['git.stack']({ url: 'https://github.com/a/b/stacks/new' }))
    rejects(() => posix['git.stack']({ url: `${url}\n` }))
  })

  it('validates git.searchReferences repository owner, repo name, and bounded query', () => {
    expect(posix['git.searchReferences']({ owner: 'KettuAI', repo: 'Kettu', query: '' })).toEqual({
      owner: 'KettuAI',
      repo: 'Kettu',
      query: '',
    })
    expect(
      posix['git.searchReferences']({ owner: 'octo-org', repo: 'app.ts', query: '2600' }),
    ).toEqual({
      owner: 'octo-org',
      repo: 'app.ts',
      query: '2600',
    })
    rejects(() => posix['git.searchReferences']({}))
    rejects(() => posix['git.searchReferences']({ owner: '-bad', repo: 'Kettu', query: '' }))
    rejects(() => posix['git.searchReferences']({ owner: 'KettuAI', repo: '..', query: '' }))
    rejects(() => posix['git.searchReferences']({ owner: 'KettuAI', repo: 'a/b', query: '' }))
    rejects(() => posix['git.searchReferences']({ owner: 'KettuAI', repo: 'Kettu', query: 'a\0b' }))
    rejects(() =>
      posix['git.searchReferences']({ owner: 'KettuAI', repo: 'Kettu', query: 'x'.repeat(121) }),
    )
  })

  it('watches only github.com pull request, issue, and stack addresses, a bounded number', () => {
    const pull = 'https://github.com/KettuAI/Kettu/pull/546'
    const issue = 'https://github.com/KettuAI/Kettu/issues/546'
    const stack = 'https://github.com/KettuAI/Kettu/stacks/42'
    expect(posix['git.watchReferences']({ urls: [pull, issue, stack] })).toEqual({
      urls: [pull, issue, stack],
    })
    expect(posix['git.watchReferences']({ urls: [pull], boardUrls: [pull] })).toEqual({
      urls: [pull],
      boardUrls: [pull],
    })
    expect(posix['git.watchReferences']({ urls: [pull], refresh: true })).toEqual({
      urls: [pull],
      refresh: true,
    })
    expect(posix['git.pullRequest']({ url: pull, fresh: true })).toEqual({
      url: pull,
      fresh: true,
    })
    expect(posix['git.issue']({ url: issue, fresh: true })).toEqual({ url: issue, fresh: true })
    expect(posix['git.watchReferences']({ urls: [] })).toEqual({ urls: [] })
    rejects(() => posix['git.watchReferences']({ urls: [], boardUrls: 'not-array' }))
    rejects(() => posix['git.watchReferences']({ urls: [pull], refresh: 'yes' }))
    rejects(() =>
      posix['git.watchReferences']({ urls: [], boardUrls: ['https://github.com/a/b/commit/1'] }),
    )
    rejects(() => posix['git.pullRequest']({ url: pull, fresh: 'yes' }))
    rejects(() => posix['git.issue']({ url: issue, fresh: 1 }))
    rejects(() => posix['git.watchReferences']({}))
    rejects(() => posix['git.watchReferences']({ urls: pull }))
    rejects(() => posix['git.watchReferences']({ urls: [pull, 7] }))
    rejects(() => posix['git.watchReferences']({ urls: ['https://github.com/a/b/commit/1'] }))
    rejects(() => posix['git.watchReferences']({ urls: ['http://github.com/a/b/pull/1'] }))
    rejects(() => posix['git.watchReferences']({ urls: ['https://github.example.com/a/b/pull/1'] }))
    rejects(() =>
      posix['git.watchReferences']({ urls: ['https://github.com/a/b/pull/1?x=--repo'] }),
    )
    rejects(() => posix['git.watchReferences']({ urls: [`${pull}\n`] }))
    rejects(() => posix['git.watchReferences']({ urls: Array.from({ length: 101 }, () => pull) }))
    expect(
      posix['git.watchReferences']({ urls: Array.from({ length: 100 }, () => pull) }).urls,
    ).toHaveLength(100)
  })
})

describe('memory requests', () => {
  const project = { layer: 'project', project: '/repo' }
  const draft = { title: 'Runs tests with pnpm', description: '', body: 'pnpm test <file>' }

  it('takes a scope of the global layer or of a project by its absolute path', () => {
    expect(posix['memory.list']({ scope: { layer: 'global' } })).toEqual({
      scope: { layer: 'global' },
    })
    expect(posix['memory.list']({ scope: project })).toEqual({ scope: project })
    rejects(() => posix['memory.list']({ scope: { layer: 'project', project: 'repo' } }))
    rejects(() => posix['memory.list']({ scope: { layer: 'project' } }))
    rejects(() => posix['memory.list']({ scope: { layer: 'global', project: '/repo' } }))
    rejects(() => posix['memory.list']({ scope: { layer: 'user' } }))
    expect(windows['memory.list']({ scope: { layer: 'project', project: 'C:\\repo' } })).toEqual({
      scope: { layer: 'project', project: 'C:\\repo' },
    })
  })

  it('saves a draft within the limits, as a new entry or an existing one by its id', () => {
    expect(posix['memory.save']({ scope: project, id: null, draft })).toEqual({
      scope: project,
      id: null,
      draft,
    })
    expect(posix['memory.save']({ scope: project, id: 'runs-tests', draft })).toEqual({
      scope: project,
      id: 'runs-tests',
      draft,
    })
    rejects(() => posix['memory.save']({ scope: project, id: '../x', draft }))
    rejects(() =>
      posix['memory.save']({ scope: project, id: null, draft: { ...draft, title: ' ' } }),
    )
    rejects(() =>
      posix['memory.save']({
        scope: project,
        id: null,
        draft: { ...draft, title: 'x'.repeat(81) },
      }),
    )
    rejects(() =>
      posix['memory.save']({
        scope: project,
        id: null,
        draft: { ...draft, body: 'x'.repeat(8001) },
      }),
    )
    rejects(() => posix['memory.save']({ scope: project, id: null, draft: { title: 'x' } }))
    expect(posix['memory.remove']({ scope: project, id: 'Mem0:item_1/v2' })).toEqual({
      scope: project,
      id: 'Mem0:item_1/v2',
    })
    rejects(() => posix['memory.remove']({ scope: project, id: 'bad id' }))
    rejects(() => posix['memory.remove']({ scope: project, id: 'bad[id]' }))
    rejects(() => posix['memory.moveToGlobal']({ project: 'repo', id: 'runs-tests' }))
  })

  it('validates memory.list pagination/query, memory.query, memory.get, memory.setProviders, and memory.backendStatus', () => {
    expect(posix['memory.list']({ scope: project, query: 'pnpm', offset: 10, limit: 50 })).toEqual({
      scope: project,
      query: 'pnpm',
      offset: 10,
      limit: 50,
    })
    expect(
      posix['memory.query']({ scope: { layer: 'global' }, query: 'style', offset: 0, limit: 25 }),
    ).toEqual({
      scope: { layer: 'global' },
      query: 'style',
      offset: 0,
      limit: 25,
    })
    rejects(() => posix['memory.list']({ scope: project, limit: 101 }))
    rejects(() => posix['memory.list']({ scope: project, offset: -1 }))

    expect(posix['memory.get']({ scope: project, id: 'Mem0:abc_1' })).toEqual({
      scope: project,
      id: 'Mem0:abc_1',
    })
    rejects(() => posix['memory.get']({ scope: project, id: '../etc' }))

    const pluginBackend = 'plugin:p0123456789ab:mem0'
    expect(
      posix['memory.setProviders']({
        defaultBackend: 'builtin',
        layerOverrides: { global: pluginBackend, project: null },
      }),
    ).toEqual({
      defaultBackend: 'builtin',
      layerOverrides: { global: pluginBackend, project: null },
    })
    expect(
      posix['memory.setProviders']({
        defaultBackend: pluginBackend,
        layerOverrides: { global: 'builtin' },
        patch: { defaultBackend: pluginBackend },
      }),
    ).toEqual({
      defaultBackend: pluginBackend,
      layerOverrides: { global: 'builtin' },
      patch: { defaultBackend: pluginBackend },
    })
    expect(
      posix['memory.setProviders']({
        patch: { layerOverrides: { global: pluginBackend, project: null, bot: undefined } },
      }),
    ).toEqual({
      patch: { layerOverrides: { global: pluginBackend, project: null } },
    })
    rejects(() => posix['memory.setProviders']({ defaultBackend: 'unknown-backend' }))
    rejects(() =>
      posix['memory.setProviders']({
        defaultBackend: 'builtin',
        layerOverrides: { workspace: 'builtin' },
      }),
    )
    rejects(() => posix['memory.setProviders']({ patch: {} }))
    rejects(() => posix['memory.setProviders']({ patch: { layerOverrides: {} } }))
    rejects(() =>
      posix['memory.setProviders']({ patch: { layerOverrides: { global: undefined } } }),
    )
    rejects(() => posix['memory.setProviders']({ patch: null }))
    rejects(() => posix['memory.setProviders']({ patch: { defaultBackend: 'unknown-backend' } }))
    rejects(() =>
      posix['memory.setProviders']({
        patch: { layerOverrides: { workspace: 'builtin' } },
      }),
    )
    rejects(() =>
      posix['memory.setProviders']({
        layerOverrides: { global: 'builtin' },
        patch: { layerOverrides: { global: 'builtin' } },
      }),
    )

    expect(posix['memory.backendStatus']({ backendId: 'builtin' })).toEqual({
      backendId: 'builtin',
    })
    expect(posix['memory.backendStatus']({ backendId: pluginBackend })).toEqual({
      backendId: pluginBackend,
    })
    rejects(() => posix['memory.backendStatus']({ backendId: 'plugin:bad' }))
  })

  it('takes an answer to a proposed global write and an Undo', () => {
    for (const decision of ['remember', 'skip']) {
      expect(posix['sessions.answerMemory']({ sessionId: 's', entryId: 'e:1', decision })).toEqual({
        sessionId: 's',
        entryId: 'e:1',
        decision,
      })
    }
    rejects(() =>
      posix['sessions.answerMemory']({ sessionId: 's', entryId: 'e:1', decision: 'accept' }),
    )
    expect(posix['sessions.undoMemory']({ sessionId: 's', entryId: 'e:1', other: 1 })).toEqual({
      sessionId: 's',
      entryId: 'e:1',
    })
    rejects(() => posix['sessions.undoMemory']({ sessionId: 's' }))
  })

  it('imports only known agents and absolute project paths', () => {
    const sources = [{ agentId: 'claude-code', project: '/repo' }]
    expect(posix['memory.import']({ sources, global: ['k1'] })).toEqual({
      sources,
      global: ['k1'],
    })
    rejects(() => posix['memory.import']({ sources: [{ agentId: 'other', project: '/repo' }] }))
    rejects(() =>
      posix['memory.import']({ sources: [{ agentId: 'codex', project: 'repo' }], global: [] }),
    )
    rejects(() => posix['memory.import']({ sources, global: [7] }))
    rejects(() => posix['memory.setEnabled']({ enabled: 'yes' }))
    expect(posix['memory.setBotEnabled']({ enabled: true })).toEqual({ enabled: true })
    expect(posix['memory.setBotEnabled']({ enabled: false })).toEqual({ enabled: false })
    rejects(() => posix['memory.setBotEnabled']({ enabled: 'yes' }))
    rejects(() => posix['memory.setBotEnabled']({}))
  })
})

describe('worktree requests', () => {
  const settings = {
    branchTemplate: '{type}/{issue}-{slug}',
    copy: ['.env', '.claude/settings.local.json'],
    setup: 'pnpm install',
    waitForSetup: true,
  }

  it('takes a base and a branch for a new session, and refuses what git would read otherwise', () => {
    const create = (worktree: unknown) =>
      posix['sessions.create']({ agentId: 'codex', projectPath: '/repo', worktree })
    expect(create({ base: 'main', branch: 'kettu/fix-login' })).toMatchObject({
      worktree: { base: 'main', branch: 'kettu/fix-login' },
    })
    expect(create({ base: 'refs/heads/feat/x' })).toMatchObject({
      worktree: { base: 'refs/heads/feat/x' },
    })
    expect(create({ base: 'main', repositories: ['/repo/a', '/repo/b', '/repo/a'] })).toMatchObject(
      {
        worktree: { base: 'main', repositories: ['/repo/a', '/repo/b'] },
      },
    )
    rejects(() => create({ base: 'main', repositories: [] }))
    rejects(() => create({ base: 'main', repositories: ['relative/repo'] }))
    rejects(() => create({ base: 'main', repositories: ['/repo\0bad'] }))
    rejects(() =>
      create({
        base: 'main',
        repositories: Array.from({ length: 129 }, (_, i) => `/repo/${i}`),
      }),
    )
    for (const base of ['-x', '--all', 'main~1', 'a b', 'main\0', 'HEAD:path', '']) {
      rejects(() => create({ base }))
    }
    for (const branch of ['-b', 'a..b', 'a@{1}', 'x.lock', 'a b', 'x'.repeat(101), 'HEAD']) {
      rejects(() => create({ base: 'main', branch }))
    }
    rejects(() => create('main'))
  })

  it('accepts worktree: { path } for an existing worktree and rejects invalid or mixed forms', () => {
    const createPosix = (worktree: unknown) =>
      posix['sessions.create']({ agentId: 'codex', projectPath: '/repo', worktree })
    expect(createPosix({ path: '/repo-worktrees/wt-1' })).toMatchObject({
      worktree: { path: '/repo-worktrees/wt-1' },
    })
    expect(
      windows['sessions.create']({
        agentId: 'codex',
        projectPath: 'C:\\repo',
        worktree: { path: 'C:\\repo-worktrees\\wt-1' },
      }),
    ).toMatchObject({
      worktree: { path: 'C:\\repo-worktrees\\wt-1' },
    })
    rejects(() => createPosix({ path: 'relative/wt' }))
    rejects(() => createPosix({ path: '' }))
    rejects(() => createPosix({ path: '/wt\0bad' }))
    rejects(() => createPosix({ path: '/repo-worktrees/wt-1', base: 'main' }))
    rejects(() => createPosix({ path: '/repo-worktrees/wt-1', branch: 'kettu/a' }))
    rejects(() => createPosix({ path: '/repo-worktrees/wt-1', repositories: ['/repo/a'] }))
  })

  it('forks into a new or the same worktree only', () => {
    expect(posix['sessions.fork']({ sessionId: 's', worktree: 'same' })).toEqual({
      sessionId: 's',
      worktree: 'same',
    })
    rejects(() => posix['sessions.fork']({ sessionId: 's', worktree: 'other' }))
  })

  it('validates session branch listing and branch switching parameters', () => {
    expect(posix['sessions.branches']({ sessionId: 's' })).toEqual({ sessionId: 's' })
    rejects(() => posix['sessions.branches']({}))
    rejects(() => posix['sessions.branches']({ sessionId: '' }))

    expect(posix['sessions.switchBranch']({ sessionId: 's', branchId: 'leaf-1' })).toEqual({
      sessionId: 's',
      branchId: 'leaf-1',
    })
    rejects(() => posix['sessions.switchBranch']({ sessionId: 's' }))
    rejects(() => posix['sessions.switchBranch']({ sessionId: 's', branchId: '' }))
    rejects(() => posix['sessions.switchBranch']({ sessionId: 's', branchId: 123 }))
    rejects(() => posix['sessions.switchBranch']({ sessionId: 's', branchId: 'x'.repeat(1025) }))
  })

  it('removes a worktree only against the state the user was shown', () => {
    const expected = {
      exists: true,
      branchExists: true,
      head: 'a'.repeat(40),
      uncommitted: 0,
      unpushed: 0,
      merged: true,
    }
    expect(posix['worktrees.remove']({ sessionId: 's', branch: 'delete', expected })).toEqual({
      sessionId: 's',
      branch: 'delete',
      expected,
    })
    // What tells the host that commits outside the branch were shown must reach it.
    const shown = { ...expected, checkout: 'b'.repeat(40), unsavedHead: true }
    expect(
      posix['worktrees.remove']({ sessionId: 's', branch: 'keep', expected: shown }),
    ).toMatchObject({ expected: shown })
    expect(
      posix['bots.deliveryAction']({ requestId: 'r', action: 'discard', expected: shown }),
    ).toEqual({ requestId: 'r', action: 'discard', expected: shown })
    expect(
      posix['bots.deliveryAction']({
        requestId: 'r',
        action: 'merge',
        note: 'do not touch config',
      }),
    ).toEqual({ requestId: 'r', action: 'merge', note: 'do not touch config' })
    rejects(() => posix['bots.deliveryAction']({ requestId: 'r', action: 'merge', note: '' }))
    rejects(() => posix['bots.deliveryAction']({ requestId: 'r', action: 'merge', note: 123 }))
    expect(
      posix['tasks.removeWorktree']({ taskId: 't-0123456789ab', lane: 'l', expected: shown }),
    ).toEqual({ taskId: 't-0123456789ab', lane: 'l', expected: shown })
    rejects(() => posix['tasks.removeWorktree']({ taskId: 't-0123456789ab', lane: 'l' }))
    rejects(() =>
      posix['worktrees.remove']({
        sessionId: 's',
        branch: 'keep',
        expected: { ...expected, checkout: '--all' },
      }),
    )
    rejects(() => posix['worktrees.remove']({ sessionId: 's', branch: 'force', expected }))
    rejects(() => posix['worktrees.remove']({ sessionId: 's', branch: 'keep' }))
    rejects(() =>
      posix['worktrees.remove']({
        sessionId: 's',
        branch: 'keep',
        expected: { ...expected, uncommitted: -1 },
      }),
    )
    rejects(() =>
      posix['worktrees.remove']({
        sessionId: 's',
        branch: 'keep',
        expected: { ...expected, head: '--all' },
      }),
    )
  })

  it('reads the setup output whole or from an offset', () => {
    expect(posix['worktrees.setupLog']({ sessionId: 's' })).toEqual({ sessionId: 's' })
    expect(posix['worktrees.setupLog']({ sessionId: 's', from: 1200 })).toEqual({
      sessionId: 's',
      from: 1200,
    })
    rejects(() => posix['worktrees.setupLog']({ sessionId: 's', from: -1 }))
    rejects(() => posix['worktrees.setupLog']({ sessionId: 's', from: 1.5 }))
    rejects(() => posix['worktrees.setupLog']({ sessionId: 's', from: '10' }))
  })

  it('validates worktrees.addRepository parameters', () => {
    expect(
      posix['worktrees.addRepository']({
        sessionId: 's',
        repositoryPath: '/work/ws/repo-c',
      }),
    ).toEqual({ sessionId: 's', repositoryPath: '/work/ws/repo-c' })
    expect(
      posix['worktrees.addRepository']({
        sessionId: 's',
        repositoryPath: '/work/ws/repo-c',
        base: 'develop',
      }),
    ).toEqual({ sessionId: 's', repositoryPath: '/work/ws/repo-c', base: 'develop' })
    rejects(() => posix['worktrees.addRepository']({ sessionId: 's', repositoryPath: 'rel/repo' }))
    rejects(() =>
      posix['worktrees.addRepository']({
        sessionId: 's',
        repositoryPath: '/work/ws/repo-c',
        base: '--all',
      }),
    )
    rejects(() =>
      posix['worktrees.addRepository']({ sessionId: '', repositoryPath: '/work/ws/repo-c' }),
    )
  })

  it("checks a project's worktree settings as the host will use them", () => {
    const set = (value: unknown, validators = posix) =>
      validators['projects.setWorktreeSettings']({ path: '/repo', settings: value })
    expect(set(settings)).toEqual({ path: '/repo', settings })
    expect(set({ ...settings, copy: ['./.env', '.env'], setup: null })).toEqual({
      path: '/repo',
      settings: { ...settings, copy: ['.env'], setup: null },
    })
    for (const branchTemplate of ['{user}/{slug}', '-{slug}', '{slug}..x', 'x'.repeat(201)]) {
      rejects(() => set({ ...settings, branchTemplate }))
    }
    for (const entry of [
      '/etc/passwd',
      '../secret',
      'a/../../b',
      '*.env',
      '.git/config',
      '.',
      '',
    ]) {
      rejects(() => set({ ...settings, copy: [entry] }))
    }
    rejects(() => set({ ...settings, copy: ['C:\\secret'] }, windows))
    rejects(() => set({ ...settings, copy: ['a:b'] }, windows))
    rejects(() => set({ ...settings, copy: Array.from({ length: 101 }, (_, i) => `f${i}`) }))
    for (const setup of ['', '   ', 'x'.repeat(8193), 'a\0b', 3]) {
      rejects(() => set({ ...settings, setup }))
    }
    expect(set({ ...settings, repositories: 'all' })).toEqual({
      path: '/repo',
      settings: { ...settings, repositories: 'all' },
    })
    expect(set({ ...settings, repositories: ['/repo/a', '/repo/a', '/repo/b'] })).toEqual({
      path: '/repo',
      settings: { ...settings, repositories: ['/repo/a', '/repo/b'] },
    })
    expect(set({ ...settings, repositories: [] })).toEqual({
      path: '/repo',
      settings: { ...settings, repositories: [] },
    })
    rejects(() => set({ ...settings, repositories: 'some' }))
    rejects(() => set({ ...settings, repositories: ['relative/path'] }))
    for (const defaultWorkspace of ['inherit', 'local', 'worktree'] as const) {
      expect(set({ ...settings, defaultWorkspace })).toEqual({
        path: '/repo',
        settings: { ...settings, defaultWorkspace },
      })
    }
    for (const badWorkspace of ['remember', 'auto', '', null, 1]) {
      rejects(() => set({ ...settings, defaultWorkspace: badWorkspace }))
    }
    for (const setupMinutes of [10, 30, 60]) {
      expect(set({ ...settings, setupMinutes })).toEqual({
        path: '/repo',
        settings: { ...settings, setupMinutes },
      })
    }
    for (const setupMinutes of [0, -10, 11, 1e9, '10', null, Number.NaN]) {
      rejects(() => set({ ...settings, setupMinutes }))
    }
    rejects(() => set({ ...settings, waitForSetup: 'yes' }))
    rejects(() => posix['projects.setWorktreeSettings']({ path: 'repo', settings }))

    const change = (changes: unknown) =>
      posix['projects.updateWorktreeSettings']({ path: '/repo', changes })
    expect(change({ branchTemplate: 'alpha/{slug}' })).toEqual({
      path: '/repo',
      changes: { branchTemplate: 'alpha/{slug}' },
    })
    expect(change({ copy: ['./.env'], setup: null, botsOnCurrentBranch: false })).toEqual({
      path: '/repo',
      changes: { copy: ['.env'], setup: null, botsOnCurrentBranch: false },
    })
    expect(change({ setupMinutes: 30 })).toEqual({ path: '/repo', changes: { setupMinutes: 30 } })
    rejects(() => change({ setupMinutes: 45 }))
    rejects(() => change({ branchTemplate: '{user}/{slug}' }))
    rejects(() => change({ copy: ['../secret'] }))
    rejects(() => change({ setup: 'a\0b' }))
    rejects(() => change({ waitForSetup: 'yes' }))
    rejects(() => change({ repositories: ['relative/path'] }))
    rejects(() => change({ unknown: true }))
    rejects(() => change({}))
    rejects(() => change(undefined))
    rejects(() => posix['projects.updateWorktreeSettings']({ path: 'repo', changes: { copy: [] } }))
  })

  it("keeps a queued message's comment summary only when it reads", () => {
    const content = [{ type: 'text', text: '> a\n\nb' }]
    const comments = { count: 2, text: 'Looks good' }
    expect(posix['sessions.queue']({ sessionId: 's', content, comments })).toEqual({
      sessionId: 's',
      content,
      comments,
    })
    expect(posix['sessions.queue']({ sessionId: 's', content })).toEqual({
      sessionId: 's',
      content,
    })
    const start = { agentId: 'codex', projectPath: null }
    expect(posix['sessions.create']({ ...start, requestId: 'm-1' })).toEqual({
      ...start,
      requestId: 'm-1',
    })
    for (const requestId of ['', '   ', 42]) {
      rejects(() => posix['sessions.create']({ ...start, requestId }))
    }
    expect(posix['sessions.queue']({ sessionId: 's', content, requestId: 'op-1' })).toEqual({
      sessionId: 's',
      content,
      requestId: 'op-1',
    })
    rejects(() => posix['sessions.queue']({ sessionId: 's', content, requestId: '' }))
    rejects(() => posix['sessions.queue']({ sessionId: 's', content, requestId: '   ' }))
    rejects(() => posix['sessions.queue']({ sessionId: 's', content, requestId: 42 }))
    const sends = {
      'sessions.prompt': { sessionId: 's', content },
      'sessions.send': { sessionId: 's', content },
      'sessions.retryEmpty': { sessionId: 's', entryId: 'e' },
      'sessions.switchAgent': { sessionId: 's', agentId: 'codex', content },
      'sessions.delegate': { sessionId: 's', agentId: 'codex', content },
      'bots.sendChat': { botId: 'b', chatId: 'c', text: 'x' },
      'bots.handoff': { botId: 'b', sessionId: 's', text: 'x' },
      'sessions.sideAsk': { sessionId: 's', question: 'Why?' },
      'sessions.toolSend': { sessionId: 's', text: 'x' },
      'sessions.create': { agentId: 'codex', projectPath: null },
      'tasks.start': {
        projectPath: '/repo',
        workflowId: 'w-1',
        text: 'x',
        agentId: 'codex',
        options: {},
      },
      'tasks.retriggerStep': { taskId: 't-0123456789ab', stepId: 'build', text: 'x' },
    } as const
    for (const [method, params] of Object.entries(sends)) {
      const check = posix[method as keyof typeof sends] as (params: unknown) => unknown
      expect(check({ ...params, requestId: 'op-1' })).toEqual({ ...params, requestId: 'op-1' })
      expect(check(params)).toEqual(params)
      rejects(() => check({ ...params, requestId: ' ' }))
    }
    expect(posix['sessions.checkSend']({ scope: 's', requestId: 'op-1', x: 1 })).toEqual({
      scope: 's',
      requestId: 'op-1',
    })
    rejects(() => posix['sessions.checkSend']({ scope: 's' }))
    for (const bad of [
      { count: 0, text: 'x' },
      { count: 1.5, text: 'x' },
      { count: 1, text: '' },
      { count: 1, text: 'x'.repeat(501) },
      { count: 1 },
      'two',
    ]) {
      rejects(() => posix['sessions.queue']({ sessionId: 's', content, comments: bad }))
    }
  })

  it('validates sessions.unqueue holdForUndo and undo lifecycle requests', () => {
    expect(posix['sessions.unqueue']({ sessionId: 's', itemId: 'item-1' })).toEqual({
      sessionId: 's',
      itemId: 'item-1',
    })
    expect(
      posix['sessions.unqueue']({ sessionId: 's', itemId: 'item-1', holdForUndo: true }),
    ).toEqual({
      sessionId: 's',
      itemId: 'item-1',
      holdForUndo: true,
    })
    expect(
      posix['sessions.unqueue']({ sessionId: 's', itemId: 'item-1', holdForUndo: false }),
    ).toEqual({
      sessionId: 's',
      itemId: 'item-1',
    })
    expect(
      posix['sessions.unqueue']({ sessionId: 's', itemId: 'item-1', holdForEdit: true }),
    ).toEqual({
      sessionId: 's',
      itemId: 'item-1',
      holdForEdit: true,
    })
    expect(
      posix['sessions.unqueue']({ sessionId: 's', itemId: 'item-1', holdForEdit: false }),
    ).toEqual({
      sessionId: 's',
      itemId: 'item-1',
    })
    rejects(() =>
      posix['sessions.unqueue']({ sessionId: 's', itemId: 'item-1', holdForUndo: 'yes' }),
    )
    rejects(() =>
      posix['sessions.unqueue']({ sessionId: 's', itemId: 'item-1', holdForEdit: 'yes' }),
    )
    rejects(() =>
      posix['sessions.unqueue']({
        sessionId: 's',
        itemId: 'item-1',
        holdForUndo: true,
        holdForEdit: true,
      }),
    )
    expect(posix['sessions.restoreUnqueued']({ sessionId: 's', itemId: 'item-1' })).toEqual({
      sessionId: 's',
      itemId: 'item-1',
    })
    expect(posix['sessions.discardUnqueued']({ sessionId: 's', itemId: 'item-1' })).toEqual({
      sessionId: 's',
      itemId: 'item-1',
    })
    rejects(() => posix['sessions.restoreUnqueued']({ sessionId: 's', itemId: '' }))
    rejects(() => posix['sessions.discardUnqueued']({ sessionId: 's', itemId: '' }))
  })

  it("runs only a reply's code block that shows all it runs", () => {
    expect(
      posix['sessions.runCommand']({
        sessionId: 's',
        command: 'sudo true\npnpm dev',
        notify: true,
      }),
    ).toEqual({ sessionId: 's', command: 'sudo true\npnpm dev', notify: true })
    for (const command of ['', ' \n ', 'ls\r', 'ls\x1b[A', 'rm -rf a\u202e', 'cd\u200b/tmp']) {
      rejects(() => posix['sessions.runCommand']({ sessionId: 's', command, notify: false }))
    }
    rejects(() =>
      posix['sessions.runCommand']({
        sessionId: 's',
        command: 'a'.repeat(16 * 1024 + 1),
        notify: false,
      }),
    )
    rejects(() => posix['sessions.runCommand']({ sessionId: 's', command: 'ls' }))
  })

  it('validates sessions.runProjectScript strictly', () => {
    expect(
      posix['sessions.runProjectScript']({ sessionId: 's', scriptId: 'script_abc123-1' }),
    ).toEqual({
      sessionId: 's',
      scriptId: 'script_abc123-1',
    })
    rejects(() => posix['sessions.runProjectScript']({ sessionId: 's', scriptId: '' }))
    rejects(() => posix['sessions.runProjectScript']({ sessionId: 's', scriptId: '../escape' }))
    rejects(() => posix['sessions.runProjectScript']({ sessionId: 's', scriptId: 'a b' }))
    rejects(() => posix['sessions.runProjectScript']({ sessionId: 's', scriptId: 'x'.repeat(65) }))
    rejects(() => posix['sessions.runProjectScript']({ sessionId: 's' }))
  })

  it('validates sessions.previewUndoTurn and sessions.undoTurn payloads strictly', () => {
    const sha = 'a'.repeat(64)
    expect(
      posix['sessions.previewUndoTurn']({ sessionId: 's', toolIds: ['t:1', 't:2'], extra: 1 }),
    ).toEqual({ sessionId: 's', toolIds: ['t:1', 't:2'] })
    rejects(() => posix['sessions.previewUndoTurn']({ sessionId: 's', toolIds: [] }))
    rejects(() => posix['sessions.previewUndoTurn']({ sessionId: 's', toolIds: [''] }))

    expect(
      posix['sessions.undoTurn']({
        sessionId: 's',
        toolIds: ['t:1'],
        expectedDigests: [
          { path: 'a.ts', exists: true, sha256: sha, size: 12, extra: true },
          { path: 'b.ts', exists: false, sha256: null, size: null },
        ],
      }),
    ).toEqual({
      sessionId: 's',
      toolIds: ['t:1'],
      expectedDigests: [
        { path: 'a.ts', exists: true, sha256: sha, size: 12 },
        { path: 'b.ts', exists: false, sha256: null, size: null },
      ],
    })
    rejects(() =>
      posix['sessions.undoTurn']({
        sessionId: 's',
        toolIds: ['t:1'],
        expectedDigests: [{ path: 'a.ts', exists: true, sha256: 'not-a-sha', size: 1 }],
      }),
    )
    rejects(() =>
      posix['sessions.undoTurn']({
        sessionId: 's',
        toolIds: ['t:1'],
        expectedDigests: [{ path: 'a\0.ts', exists: true, sha256: sha, size: 1 }],
      }),
    )
    rejects(() =>
      posix['sessions.undoTurn']({
        sessionId: 's',
        toolIds: ['t:1'],
        expectedDigests: [{ path: 'a.ts', exists: true, sha256: sha, size: -1 }],
      }),
    )
  })

  it('validates market.translateListing payloads strictly', () => {
    expect(
      posix['market.translateListing']({ text: 'Builds pages.', language: 'zh-CN', extra: 1 }),
    ).toEqual({ text: 'Builds pages.', language: 'zh-CN' })
    rejects(() => posix['market.translateListing']({ text: '  ', language: 'zh-CN' }))
    rejects(() =>
      posix['market.translateListing']({
        text: 'x'.repeat(THOUGHT_TRANSLATE_MAX_CHARS + 1),
        language: 'zh-CN',
      }),
    )
    rejects(() => posix['market.translateListing']({ text: 'Hi', language: 'zh_CN; rm -rf /' }))
  })

  it('validates sessions.translateThought payloads strictly', () => {
    expect(
      posix['sessions.translateThought']({
        sessionId: 's1',
        entryId: 'm:1#thought',
        text: 'Inspecting files.',
        language: 'zh-CN',
        extra: true,
      }),
    ).toEqual({
      sessionId: 's1',
      entryId: 'm:1#thought',
      text: 'Inspecting files.',
      language: 'zh-CN',
    })
    for (const [auto, kept] of [
      [true, { auto: true }],
      [false, {}],
    ] as const) {
      const params = { sessionId: 's1', entryId: 'e1', text: 'Inspecting.', language: 'en' }
      expect(posix['sessions.translateThought']({ ...params, auto })).toEqual({
        ...params,
        ...kept,
      })
    }
    rejects(() =>
      posix['sessions.translateThought']({
        sessionId: 's1',
        entryId: 'm:1#thought',
        text: '   \n  ',
        language: 'zh-CN',
      }),
    )
    rejects(() =>
      posix['sessions.translateThought']({
        sessionId: 's1',
        entryId: 'm:1#thought',
        text: 'x'.repeat(THOUGHT_TRANSLATE_MAX_CHARS + 1),
        language: 'zh-CN',
      }),
    )
    rejects(() =>
      posix['sessions.translateThought']({
        sessionId: 's1',
        entryId: 'm:1#thought',
        text: 'Inspecting files.',
        language: 'zh_CN; rm -rf /',
      }),
    )
    rejects(() =>
      posix['sessions.translateThought']({
        sessionId: 's1',
        text: 'Inspecting files.',
        language: 'en',
      }),
    )
  })

  it('validates sessions.regenerateTitle payloads strictly', () => {
    expect(
      posix['sessions.regenerateTitle']({
        sessionId: 's1',
        extra: 'ignored',
      }),
    ).toEqual({
      sessionId: 's1',
    })
    expect(
      posix['sessions.regenerateTitle']({
        sessionId: 's1',
        language: 'zh-CN',
        extra: 'ignored',
      }),
    ).toEqual({
      sessionId: 's1',
      language: 'zh-CN',
    })
    rejects(() => posix['sessions.regenerateTitle'](null))
    rejects(() => posix['sessions.regenerateTitle']({}))
    rejects(() => posix['sessions.regenerateTitle']({ sessionId: '' }))
    rejects(() => posix['sessions.regenerateTitle']({ sessionId: 's1', language: '' }))
    rejects(() =>
      posix['sessions.regenerateTitle']({ sessionId: 's1', language: 'zh_CN; rm -rf /' }),
    )
    rejects(() => posix['sessions.regenerateTitle']({ sessionId: 's1', language: 123 }))
  })

  it('accepts optional BCP 47 language on session and task start/prompt methods and rejects invalid tags', () => {
    expect(
      posix['sessions.create']({
        agentId: 'codex',
        projectPath: '/repo',
        prompt: [{ type: 'text', text: 'hello' }],
        language: 'zh-CN',
      }),
    ).toEqual({
      agentId: 'codex',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'hello' }],
      language: 'zh-CN',
    })
    expect(
      posix['sessions.create']({
        agentId: 'codex',
        projectPath: '/repo',
      }),
    ).toEqual({
      agentId: 'codex',
      projectPath: '/repo',
    })
    expect(
      posix['sessions.prompt']({
        sessionId: 's1',
        content: [{ type: 'text', text: 'hello' }],
        language: 'en',
      }),
    ).toEqual({
      sessionId: 's1',
      content: [{ type: 'text', text: 'hello' }],
      language: 'en',
    })
    expect(
      posix['sessions.queue']({
        sessionId: 's1',
        content: [{ type: 'text', text: 'hello' }],
        language: 'zh-CN',
      }),
    ).toEqual({
      sessionId: 's1',
      content: [{ type: 'text', text: 'hello' }],
      language: 'zh-CN',
    })
    expect(
      posix['sessions.switchAgent']({
        sessionId: 's1',
        agentId: 'codex',
        content: [{ type: 'text', text: 'hello' }],
        language: 'zh-CN',
      }),
    ).toEqual({
      sessionId: 's1',
      agentId: 'codex',
      content: [{ type: 'text', text: 'hello' }],
      language: 'zh-CN',
    })
    expect(
      posix['sessions.delegate']({
        sessionId: 's1',
        agentId: 'codex',
        content: [{ type: 'text', text: 'hello' }],
        language: 'zh-CN',
      }),
    ).toEqual({
      sessionId: 's1',
      agentId: 'codex',
      content: [{ type: 'text', text: 'hello' }],
      language: 'zh-CN',
    })
    expect(
      posix['tasks.start']({
        projectPath: '/repo',
        workflowId: 'reviewed',
        text: 'Ship feature',
        pace: 'balanced',
        agentId: 'codex',
        language: 'zh-CN',
      }),
    ).toMatchObject({ language: 'zh-CN' })
    expect(
      posix['workflows.answerSuggestion']({
        id: 'wfs-aaaaaaaaaaaa',
        answer: 'start',
        language: 'zh-CN',
      }),
    ).toEqual({
      id: 'wfs-aaaaaaaaaaaa',
      answer: 'start',
      language: 'zh-CN',
    })

    for (const bad of ['', 'zh_CN; rm -rf /', 'zh\nCN', 'a'.repeat(36), 123]) {
      rejects(() =>
        posix['sessions.create']({ agentId: 'codex', projectPath: '/repo', language: bad }),
      )
      rejects(() =>
        posix['sessions.prompt']({
          sessionId: 's1',
          content: [{ type: 'text', text: 'hi' }],
          language: bad,
        }),
      )
      rejects(() =>
        posix['sessions.queue']({
          sessionId: 's1',
          content: [{ type: 'text', text: 'hi' }],
          language: bad,
        }),
      )
      rejects(() =>
        posix['tasks.start']({
          projectPath: '/repo',
          workflowId: 'reviewed',
          text: 'Ship feature',
          pace: 'balanced',
          agentId: 'codex',
          language: bad,
        }),
      )
      rejects(() =>
        posix['workflows.answerSuggestion']({
          id: 'wfs-aaaaaaaaaaaa',
          answer: 'start',
          language: bad,
        }),
      )
    }
  })

  it('validates the roles chosen for one task on tasks.checkRoles and tasks.start (#8623)', () => {
    const start = {
      projectPath: '/repo',
      workflowId: 'reviewed',
      text: 'Ship feature',
      agentId: 'codex',
    }
    const stepRoles = { plan: 'release:shipper', build: null }
    expect(posix['tasks.start']({ ...start, stepRoles, rolesChecked: true })).toMatchObject({
      stepRoles,
      rolesChecked: true,
    })
    expect(posix['tasks.checkRoles']({ workflowId: 'reviewed', stepRoles })).toEqual({
      workflowId: 'reviewed',
      stepRoles,
    })
    expect(posix['tasks.checkRoles']({ text: 'format: 2' })).toEqual({ text: 'format: 2' })
    rejects(() => posix['tasks.checkRoles']({}))
    rejects(() => posix['tasks.checkRoles']({ workflowId: '../x' }))
    for (const bad of [{ plan: 3 }, { plan: 'a b' }, { ['x'.repeat(65)]: null }, []]) {
      rejects(() => posix['tasks.checkRoles']({ workflowId: 'reviewed', stepRoles: bad }))
      rejects(() => posix['tasks.start']({ ...start, stepRoles: bad }))
    }
  })

  it('validates optional permissionMode on tasks.start and workflows.answerSuggestion (#3312)', () => {
    for (const permissionMode of ['inherit', 'ask', 'accept-edits', 'auto', 'full-access']) {
      expect(
        posix['tasks.start']({
          projectPath: '/repo',
          workflowId: 'reviewed',
          text: 'Ship feature',
          pace: 'balanced',
          agentId: 'codex',
          permissionMode,
        }),
      ).toMatchObject({ permissionMode })
      expect(
        posix['workflows.answerSuggestion']({
          id: 'wfs-aaaaaaaaaaaa',
          answer: 'start',
          permissionMode,
        }),
      ).toMatchObject({ permissionMode })
    }

    for (const bad of ['', 'plan', 'bypassPermissions', 'yolo', 42, null]) {
      rejects(() =>
        posix['tasks.start']({
          projectPath: '/repo',
          workflowId: 'reviewed',
          text: 'Ship feature',
          pace: 'balanced',
          agentId: 'codex',
          permissionMode: bad,
        }),
      )
      rejects(() =>
        posix['workflows.answerSuggestion']({
          id: 'wfs-aaaaaaaaaaaa',
          answer: 'start',
          permissionMode: bad,
        }),
      )
    }
  })

  it('validates optional worktree choice on tasks.start and workflows.answerSuggestion (#6212)', () => {
    expect(
      posix['tasks.start']({
        projectPath: '/repo',
        workflowId: 'reviewed',
        text: 'Ship feature',
        pace: 'balanced',
        agentId: 'codex',
        worktree: false,
      }),
    ).toMatchObject({ worktree: false })

    expect(
      posix['tasks.start']({
        projectPath: '/repo',
        workflowId: 'reviewed',
        text: 'Ship feature',
        pace: 'balanced',
        agentId: 'codex',
        worktree: { repositories: ['/repo/a', '/repo/a', '/repo/b'] },
      }),
    ).toMatchObject({ worktree: { repositories: ['/repo/a', '/repo/b'] } })

    expect(
      posix['workflows.answerSuggestion']({
        id: 'wfs-aaaaaaaaaaaa',
        answer: 'start',
        worktree: false,
      }),
    ).toMatchObject({ worktree: false })

    expect(
      posix['workflows.answerSuggestion']({
        id: 'wfs-aaaaaaaaaaaa',
        answer: 'start',
        worktree: { base: 'dev', repositories: ['/repo/a'] },
      }),
    ).toMatchObject({ worktree: { base: 'dev', repositories: ['/repo/a'] } })

    for (const bad of [true, 'local', { repositories: [] }, { repositories: ['relative/path'] }]) {
      rejects(() =>
        posix['tasks.start']({
          projectPath: '/repo',
          workflowId: 'reviewed',
          text: 'Ship feature',
          pace: 'balanced',
          agentId: 'codex',
          worktree: bad,
        }),
      )
      rejects(() =>
        posix['workflows.answerSuggestion']({
          id: 'wfs-aaaaaaaaaaaa',
          answer: 'start',
          worktree: bad,
        }),
      )
    }
  })

  it('takes the steps the user leaves out only as a list of step ids', () => {
    const start = {
      projectPath: '/repo',
      workflowId: 'reviewed',
      text: 'Ship feature',
      agentId: 'codex',
    }
    const answer = { id: 'wfs-aaaaaaaaaaaa', answer: 'start' }
    const skip = ['review', 'test', 'review']
    expect(posix['tasks.start']({ ...start, skip })).toMatchObject({ skip: ['review', 'test'] })
    expect(posix['workflows.answerSuggestion']({ ...answer, skip })).toEqual({
      ...answer,
      skip: ['review', 'test'],
    })
    expect(posix['tasks.start'](start)).not.toHaveProperty('skip')
    const many = Array.from({ length: 200 }, (_, i) => `step-${i}`)
    for (const bad of ['review', null, [''], [1], ['a'.repeat(65)], many]) {
      rejects(() => posix['tasks.start']({ ...start, skip: bad }))
      rejects(() => posix['workflows.answerSuggestion']({ ...answer, skip: bad }))
    }
  })

  it('checks what changes a running task: a step left out, an early end, another outcome', () => {
    const taskId = 't-0123456789ab'
    const skipped = { taskId, stepId: 'review', skip: true }
    expect(posix['tasks.skipStep']({ ...skipped, more: 1 })).toEqual(skipped)
    for (const bad of [{ skip: undefined }, { skip: 'yes' }, { stepId: '' }, { taskId: '../x' }]) {
      rejects(() => posix['tasks.skipStep']({ ...skipped, ...bad }))
    }

    expect(posix['tasks.finishEarly']({ taskId })).toEqual({ taskId })
    rejects(() => posix['tasks.finishEarly']({}))

    const changed = { taskId, stepId: 'review', outcome: 'Fail' }
    expect(posix['tasks.changeOutcome'](changed)).toEqual(changed)
    expect(posix['tasks.changeOutcome']({ ...changed, note: 'Make it blue' })).toEqual({
      ...changed,
      note: 'Make it blue',
    })
    for (const bad of [
      { outcome: '' },
      { outcome: 'x'.repeat(61) },
      { note: 5 },
      { note: 'x'.repeat(200_000) },
      { stepId: undefined },
    ]) {
      rejects(() => posix['tasks.changeOutcome']({ ...changed, ...bad }))
    }
  })

  it('validates permissionMode on tasks.update', () => {
    for (const permissionMode of ['ask', 'accept-edits', 'auto', 'full-access']) {
      expect(
        posix['tasks.update']({
          taskId: 't-0123456789ab',
          permissionMode,
        }),
      ).toEqual({ taskId: 't-0123456789ab', permissionMode })
      expect(
        posix['tasks.pin']({
          taskId: 't-0123456789ab',
          stepId: 'build',
          pick: { agentId: 'codex', model: 'gpt-5', effort: null, permissionMode },
        }),
      ).toMatchObject({
        pick: { agentId: 'codex', model: 'gpt-5', effort: null, permissionMode },
      })
    }
    expect(
      posix['tasks.pin']({
        taskId: 't-0123456789ab',
        stepId: 'build',
        pick: { agentId: 'codex', model: 'gpt-5', effort: null, permissionMode: null },
      }),
    ).toMatchObject({
      pick: { agentId: 'codex', model: 'gpt-5', effort: null, permissionMode: null },
    })
    for (const bad of ['inherit', 'plan', 'bypassPermissions', '', 42]) {
      rejects(() =>
        posix['tasks.update']({
          taskId: 't-0123456789ab',
          permissionMode: bad,
        }),
      )
      rejects(() =>
        posix['tasks.pin']({
          taskId: 't-0123456789ab',
          stepId: 'build',
          pick: { agentId: 'codex', model: 'gpt-5', effort: null, permissionMode: bad },
        }),
      )
    }
    rejects(() =>
      posix['tasks.update']({
        taskId: 't-0123456789ab',
        permissionMode: null,
      }),
    )
    expect(
      posix['tasks.update']({ taskId: 't-0123456789ab', pinned: true, pinScope: 'sidebar' }),
    ).toEqual({ taskId: 't-0123456789ab', pinned: true, pinScope: 'sidebar' })
    expect(
      posix['tasks.update']({ taskId: 't-0123456789ab', pinned: true, pinScope: 'project' }),
    ).toEqual({ taskId: 't-0123456789ab', pinned: true, pinScope: 'project' })
    rejects(() => posix['tasks.update']({ taskId: 't-0123456789ab', pinScope: 'sidebar' }))
    rejects(() =>
      posix['tasks.update']({ taskId: 't-0123456789ab', pinned: false, pinScope: 'sidebar' }),
    )
    rejects(() =>
      posix['tasks.update']({ taskId: 't-0123456789ab', pinned: true, pinScope: 'invalid' }),
    )
  })

  it('validates optional stepModel on tasks.start and workflows.answerSuggestion (#4621)', () => {
    const locked = {
      mode: 'locked',
      pick: { agentId: 'codex', model: ' gpt-5.4 ', effort: ' high ' },
    }
    const expectedLocked = {
      mode: 'locked',
      pick: { agentId: 'codex', model: 'gpt-5.4', effort: 'high' },
    }

    expect(
      posix['tasks.start']({
        projectPath: '/repo',
        workflowId: 'reviewed',
        text: 'Ship feature',
        pace: 'balanced',
        agentId: 'codex',
        stepModel: { mode: 'auto' },
      }),
    ).toMatchObject({ stepModel: { mode: 'auto' } })
    expect(
      posix['tasks.start']({
        projectPath: '/repo',
        workflowId: 'reviewed',
        text: 'Ship feature',
        pace: 'balanced',
        agentId: 'codex',
        stepModel: locked,
      }),
    ).toMatchObject({ stepModel: expectedLocked })

    expect(
      posix['workflows.answerSuggestion']({
        id: 'wfs-aaaaaaaaaaaa',
        answer: 'start',
        stepModel: { mode: 'auto' },
      }),
    ).toMatchObject({ stepModel: { mode: 'auto' } })
    expect(
      posix['workflows.answerSuggestion']({
        id: 'wfs-aaaaaaaaaaaa',
        answer: 'start',
        stepModel: locked,
      }),
    ).toMatchObject({ stepModel: expectedLocked })

    for (const bad of [
      null,
      'auto',
      { mode: 'session' },
      { mode: 'locked' },
      { mode: 'locked', pick: null },
      { mode: 'locked', pick: { agentId: 'unknown', model: 'x', effort: null } },
      { mode: 'locked', pick: { agentId: 'codex', model: '   ', effort: null } },
    ]) {
      rejects(() =>
        posix['tasks.start']({
          projectPath: '/repo',
          workflowId: 'reviewed',
          text: 'Ship feature',
          pace: 'balanced',
          agentId: 'codex',
          stepModel: bad,
        }),
      )
      rejects(() =>
        posix['workflows.answerSuggestion']({
          id: 'wfs-aaaaaaaaaaaa',
          answer: 'start',
          stepModel: bad,
        }),
      )
    }
  })

  it('validates workflows.save and optional pace / autoAgent on tasks.start', () => {
    expect(
      posix['workflows.save']({
        text: 'format: 1\nname: Demo\nsteps: []\n',
        approve: true,
      }),
    ).toEqual({
      text: 'format: 1\nname: Demo\nsteps: []\n',
      approve: true,
    })
    expect(
      posix['workflows.save']({
        workflowId: 'demo-flow',
        text: 'format: 1\nname: Demo\nsteps: []\n',
      }),
    ).toEqual({
      workflowId: 'demo-flow',
      text: 'format: 1\nname: Demo\nsteps: []\n',
    })
    rejects(() => posix['workflows.save']({ workflowId: '../bad', text: 'format: 1' }))
    rejects(() => posix['workflows.save']({ text: 123 }))
    expect(
      posix['workflows.plan']({
        planId: 'wfplan-1',
        prompt: 'Plan a 3-step release workflow',
        currentYaml: 'format: 2\nname: Demo\nsteps: []\n',
        history: [{ role: 'user', text: 'Add review' }],
        prefs: { addReview: true, allowParallel: false },
        language: 'zh-CN',
        projectPath: '/repo',
        agentId: 'codex',
      }),
    ).toEqual({
      planId: 'wfplan-1',
      prompt: 'Plan a 3-step release workflow',
      currentYaml: 'format: 2\nname: Demo\nsteps: []\n',
      history: [{ role: 'user', text: 'Add review' }],
      prefs: { addReview: true, allowParallel: false },
      language: 'zh-CN',
      projectPath: '/repo',
      agentId: 'codex',
    })
    rejects(() => posix['workflows.plan']({ prompt: '   ' }))
    rejects(() => posix['workflows.plan']({ prompt: 'Plan', planId: '   ' }))
    rejects(() =>
      posix['workflows.plan']({ prompt: 'Plan', history: [{ role: 'system', text: 'x' }] }),
    )
    expect(posix['workflows.cancelPlan']({ planId: 'wfplan-1' })).toEqual({ planId: 'wfplan-1' })
    rejects(() => posix['workflows.cancelPlan']({ planId: '   ' }))

    const started = posix['tasks.start']({
      projectPath: '/repo',
      workflowId: 'reviewed',
      text: 'Ship feature',
      agentId: 'codex',
      autoAgent: true,
      ignorePlanLimits: true,
      stepModel: { mode: 'follow', pick: { agentId: 'codex', model: 'gpt-5', effort: null } },
      stepOverrides: {
        review: { agentId: 'claude-code', model: 'opus', effort: 'high' },
      },
    })
    expect(started).toMatchObject({
      autoAgent: true,
      ignorePlanLimits: true,
      stepModel: { mode: 'follow', pick: { agentId: 'codex', model: 'gpt-5', effort: null } },
      stepOverrides: {
        review: { agentId: 'claude-code', model: 'opus', effort: 'high' },
      },
    })
    expect(started.pace).toBeUndefined()
    expect(
      posix['tasks.start']({
        projectPath: '/repo',
        workflowId: 'reviewed',
        text: 'Legacy pace tolerated',
        agentId: 'codex',
        pace: 'thorough',
      }),
    ).toMatchObject({ pace: 'thorough' })
    rejects(() =>
      posix['tasks.start']({
        projectPath: '/repo',
        workflowId: 'reviewed',
        text: 'Ship feature',
        agentId: 'codex',
        pace: 'turbo',
      }),
    )

    // Stage 2 interaction RPC validators: triggerInput, completeStep, retriggerStep (#6221).
    expect(
      posix['tasks.triggerInput']({
        taskId: 't-0123456789ab',
        stepId: 'brief',
        text: 'Focus on desktop first',
        choice: 'Desktop',
        attachments: [{ kind: 'file', name: 'spec.md', path: '/repo/spec.md' }],
      }),
    ).toEqual({
      taskId: 't-0123456789ab',
      stepId: 'brief',
      text: 'Focus on desktop first',
      choice: 'Desktop',
      attachments: [{ kind: 'file', name: 'spec.md', path: '/repo/spec.md' }],
    })
    rejects(() =>
      posix['tasks.triggerInput']({
        taskId: 't-0123456789ab',
        stepId: 'brief',
        attachments: [{ kind: 'bad', name: 'x' }],
      }),
    )
    expect(
      posix['tasks.completeStep']({
        taskId: 't-0123456789ab',
        stepId: 'design',
        outcome: 'Done',
        note: 'Agreed on schema',
      }),
    ).toEqual({
      taskId: 't-0123456789ab',
      stepId: 'design',
      outcome: 'Done',
      note: 'Agreed on schema',
    })
    expect(
      posix['tasks.retriggerStep']({
        taskId: 't-0123456789ab',
        stepId: 'build',
        text: 'Use dark theme tokens too',
        attachments: [{ kind: 'image', name: 'mock.png', dataUrl: 'data:image/png;base64,AA==' }],
      }),
    ).toEqual({
      taskId: 't-0123456789ab',
      stepId: 'build',
      text: 'Use dark theme tokens too',
      attachments: [{ kind: 'image', name: 'mock.png', dataUrl: 'data:image/png;base64,AA==' }],
    })
    // #7074: optionalStepInputAttachments must preserve valid attachmentId and reject unsafe ids.
    expect(
      posix['tasks.triggerInput']({
        taskId: 't-0123456789ab',
        stepId: 'brief',
        attachments: [
          {
            kind: 'file',
            name: ' brief.txt ',
            mimeType: 'text/plain',
            attachmentId: '550e8400-e29b-41d4-a716-446655440000',
          },
        ],
      }),
    ).toEqual({
      taskId: 't-0123456789ab',
      stepId: 'brief',
      attachments: [
        {
          kind: 'file',
          name: 'brief.txt',
          mimeType: 'text/plain',
          attachmentId: '550e8400-e29b-41d4-a716-446655440000',
        },
      ],
    })
    expect(
      posix['tasks.retriggerStep']({
        taskId: 't-0123456789ab',
        stepId: 'build',
        attachments: [
          {
            kind: 'file',
            name: 'brief.txt',
            mimeType: 'text/plain',
            attachmentId: 'att_7074-ok',
          },
        ],
      }),
    ).toEqual({
      taskId: 't-0123456789ab',
      stepId: 'build',
      attachments: [
        {
          kind: 'file',
          name: 'brief.txt',
          mimeType: 'text/plain',
          attachmentId: 'att_7074-ok',
        },
      ],
    })
    for (const badId of [
      '',
      '   ',
      '../secret',
      'nested/id',
      'win\\id',
      'id\0null',
      'has space',
      'a'.repeat(129),
    ]) {
      rejects(() =>
        posix['tasks.retriggerStep']({
          taskId: 't-0123456789ab',
          stepId: 'build',
          attachments: [{ kind: 'file', name: 'brief.txt', attachmentId: badId }],
        }),
      )
    }
    rejects(() =>
      posix['tasks.triggerInput']({
        taskId: 't-0123456789ab',
        stepId: 'brief',
        attachments: [{ kind: 'file', name: 'brief\0.txt', path: '/repo/brief.txt' }],
      }),
    )
    rejects(() =>
      posix['tasks.triggerInput']({
        taskId: 't-0123456789ab',
        stepId: 'brief',
        attachments: [{ kind: 'file', name: 'brief.txt', path: '/repo/brief\0.txt' }],
      }),
    )
    rejects(() =>
      posix['tasks.start']({
        projectPath: '/repo',
        workflowId: 'reviewed',
        text: 'Ship feature',
        agentId: 'codex',
        autoAgent: 'yes',
      }),
    )
    rejects(() =>
      posix['tasks.start']({
        projectPath: '/repo',
        workflowId: 'reviewed',
        text: 'Ship feature',
        agentId: 'codex',
        ignorePlanLimits: 'yes',
      }),
    )

    expect(posix['tasks.ignorePlanLimits']({ taskId: 't-0123456789ab' })).toEqual({
      taskId: 't-0123456789ab',
    })
    expect(
      posix['tasks.ignorePlanLimits']({
        taskId: 't-0123456789ab',
        stepId: 'split',
        note: 'Use add-on credits',
      }),
    ).toEqual({
      taskId: 't-0123456789ab',
      stepId: 'split',
      note: 'Use add-on credits',
    })
    rejects(() => posix['tasks.ignorePlanLimits']({}))
    rejects(() => posix['tasks.ignorePlanLimits']({ taskId: 'bad-id' }))
    rejects(() => posix['tasks.ignorePlanLimits']({ taskId: 't-0123456789ab', stepId: 123 }))
    rejects(() => posix['tasks.ignorePlanLimits']({ taskId: 't-0123456789ab', note: 123 }))

    // Auto model candidate pool settings, task start overrides, and runtime adjustments (#4935).
    expect(
      posix['workflows.setSettings']({
        autoPick: { 'claude-code': true },
        autoModelPool: [
          { agentId: 'claude-code', model: 'sonnet' },
          { agentId: 'claude-code', model: '  sonnet  ' },
          { agentId: 'codex', model: 'gpt-5.4' },
        ],
      }),
    ).toEqual({
      autoPick: { 'claude-code': true },
      autoModelPool: [
        { agentId: 'claude-code', model: 'sonnet' },
        { agentId: 'codex', model: 'gpt-5.4' },
      ],
    })
    expect(posix['workflows.setSettings']({ autoModelPool: null })).toEqual({
      autoModelPool: null,
    })
    expect(posix['workflows.setSettings']({ autoModelPool: [] })).toEqual({
      autoModelPool: [],
    })
    rejects(() => posix['workflows.setSettings']({ autoModelPool: 'sonnet' }))
    rejects(() =>
      posix['workflows.setSettings']({
        autoModelPool: [{ agentId: 'claude-code', model: '   ' }],
      }),
    )
    rejects(() =>
      posix['workflows.setSettings']({
        autoModelPool: [{ agentId: 'not-an-agent!', model: 'sonnet' }],
      }),
    )

    expect(
      posix['tasks.start']({
        projectPath: '/repo',
        workflowId: 'reviewed',
        text: 'Ship feature',
        agentId: 'claude-code',
        stepModel: {
          mode: 'auto',
          pool: [{ agentId: 'claude-code', model: 'sonnet' }],
        },
      }),
    ).toMatchObject({
      stepModel: {
        mode: 'auto',
        pool: [{ agentId: 'claude-code', model: 'sonnet' }],
      },
    })
    expect(
      posix['tasks.start']({
        projectPath: '/repo',
        workflowId: 'reviewed',
        text: 'Ship feature',
        agentId: 'claude-code',
        stepModel: { mode: 'auto', pool: null },
      }),
    ).toMatchObject({
      stepModel: { mode: 'auto', pool: null },
    })
    rejects(() =>
      posix['tasks.start']({
        projectPath: '/repo',
        workflowId: 'reviewed',
        text: 'Ship feature',
        agentId: 'claude-code',
        stepModel: { mode: 'auto', pool: [{ agentId: 'claude-code', model: '' }] },
      }),
    )

    expect(
      posix['tasks.setAutoPool']({
        taskId: 't-0123456789ab',
        pool: [{ agentId: 'codex', model: 'gpt-5.4' }],
      }),
    ).toEqual({
      taskId: 't-0123456789ab',
      pool: [{ agentId: 'codex', model: 'gpt-5.4' }],
    })
    expect(posix['tasks.setAutoPool']({ taskId: 't-0123456789ab', pool: null })).toEqual({
      taskId: 't-0123456789ab',
      pool: null,
    })
    rejects(() => posix['tasks.setAutoPool']({ taskId: 't-0123456789ab' }))
    rejects(() => posix['tasks.setAutoPool']({ taskId: 'bad-id', pool: null }))

    expect(
      posix['tasks.allowSharedReview']({ taskId: 't-0123456789ab', stepId: 'review' }),
    ).toEqual({
      taskId: 't-0123456789ab',
      stepId: 'review',
    })
    rejects(() => posix['tasks.allowSharedReview']({ taskId: 't-0123456789ab' }))
  })

  it('validates sessions.recordRemoteDelegation payloads strictly', () => {
    const valid = posix['sessions.recordRemoteDelegation']
    expect(
      valid({
        sessionId: 's1',
        delegationId: 'del-1',
        phase: 'started',
        targetHostId: '0123456789abcdef0123456789abcdef',
        targetHostName: 'Work PC',
        targetHostPlatform: 'win32',
        targetSessionId: 'remote-1',
        targetProjectPath: 'C:\\repo',
        targetProjectName: 'repo',
        targetAgentId: 'codex',
        targetAgentName: 'Codex',
        targetTitle: 'Build app',
        promptPreview: 'Run Windows build',
        at: 1_700_000_000_000,
        extra: true,
      }),
    ).toEqual({
      sessionId: 's1',
      delegationId: 'del-1',
      phase: 'started',
      targetHostId: '0123456789abcdef0123456789abcdef',
      targetHostName: 'Work PC',
      targetHostPlatform: 'win32',
      targetSessionId: 'remote-1',
      targetProjectPath: 'C:\\repo',
      targetProjectName: 'repo',
      targetAgentId: 'codex',
      targetAgentName: 'Codex',
      targetTitle: 'Build app',
      promptPreview: 'Run Windows build',
      at: 1_700_000_000_000,
    })

    expect(
      valid({
        sessionId: 's1',
        delegationId: 'del-1',
        phase: 'report',
        targetHostId: null,
        targetHostName: 'This Mac',
        targetSessionId: 'local-1',
        targetProjectPath: null,
        targetProjectName: null,
        targetAgentId: 'claude-code',
        targetAgentName: 'Claude Code',
        targetTitle: 'Check logs',
        outcome: 'failed',
        error: 'Command exited with status 1',
      }),
    ).toEqual({
      sessionId: 's1',
      delegationId: 'del-1',
      phase: 'report',
      targetHostId: null,
      targetHostName: 'This Mac',
      targetSessionId: 'local-1',
      targetProjectPath: null,
      targetProjectName: null,
      targetAgentId: 'claude-code',
      targetAgentName: 'Claude Code',
      targetTitle: 'Check logs',
      outcome: 'failed',
      error: 'Command exited with status 1',
    })

    // Report phase requires a valid outcome.
    rejects(() =>
      valid({
        sessionId: 's1',
        delegationId: 'del-1',
        phase: 'report',
        targetHostId: null,
        targetHostName: 'This Mac',
        targetSessionId: 'local-1',
        targetProjectPath: null,
        targetProjectName: null,
        targetAgentId: 'codex',
        targetAgentName: 'Codex',
        targetTitle: 'Check logs',
      }),
    )
    // Invalid phase, outcome, agentId, or timestamp.
    rejects(() =>
      valid({
        sessionId: 's1',
        delegationId: 'del-1',
        phase: 'invalid',
        targetHostId: null,
        targetHostName: 'This Mac',
        targetSessionId: 'local-1',
        targetProjectPath: null,
        targetProjectName: null,
        targetAgentId: 'codex',
        targetAgentName: 'Codex',
        targetTitle: 'Check logs',
      }),
    )
    rejects(() =>
      valid({
        sessionId: 's1',
        delegationId: 'del-1',
        phase: 'report',
        outcome: 'running',
        targetHostId: null,
        targetHostName: 'This Mac',
        targetSessionId: 'local-1',
        targetProjectPath: null,
        targetProjectName: null,
        targetAgentId: 'codex',
        targetAgentName: 'Codex',
        targetTitle: 'Check logs',
      }),
    )
    rejects(() =>
      valid({
        sessionId: 's1',
        delegationId: 'del-1',
        phase: 'started',
        targetHostId: null,
        targetHostName: 'This Mac',
        targetSessionId: 'local-1',
        targetProjectPath: null,
        targetProjectName: null,
        targetAgentId: 'not-a-valid-agent!',
        targetAgentName: 'Bad',
        targetTitle: 'Check logs',
      }),
    )
    rejects(() =>
      valid({
        sessionId: 's1',
        delegationId: 'del-1',
        phase: 'started',
        targetHostId: null,
        targetHostName: 'This Mac',
        targetSessionId: 'local-1',
        targetProjectPath: null,
        targetProjectName: null,
        targetAgentId: 'codex',
        targetAgentName: 'Codex',
        targetTitle: 'Check logs',
        at: -1,
      }),
    )
  })

  it('validates Bot targetMode, bots.listTargets botId, and sessions.create scope/bot metadata', () => {
    // bots.create / bots.update targetMode validation
    expect(
      posix['bots.create']({
        name: 'Lead',
        handle: 'lead',
        agentId: 'codex',
        targetMode: 'local',
      }),
    ).toMatchObject({ name: 'Lead', handle: 'lead', agentId: 'codex', targetMode: 'local' })
    expect(
      posix['bots.update']({
        botId: 'bot-aabbcc112233',
        changes: { targetMode: 'selected', targets: [{ hostId: null, projectPath: '/repo' }] },
      }),
    ).toMatchObject({
      botId: 'bot-aabbcc112233',
      changes: { targetMode: 'selected', targets: [{ hostId: null, projectPath: '/repo' }] },
    })
    const pdf = { kind: 'skill', id: 'a/b:pdf', name: 'pdf', source: 'catalog' }
    const edit = (toolsEdit: unknown) =>
      posix['bots.update']({ botId: 'bot-aabbcc112233', changes: { toolsEdit } })
    expect(edit({ put: [pdf], remove: [{ kind: 'mcp', id: 'exa' }], uninstall: true })).toEqual({
      botId: 'bot-aabbcc112233',
      changes: {
        toolsEdit: { put: [pdf], remove: [{ kind: 'mcp', id: 'exa' }], uninstall: true },
      },
    })
    rejects(() => edit({ put: [pdf, pdf] }))
    rejects(() => edit({ put: [{ ...pdf, kind: 'plugin' }] }))
    rejects(() => edit({ remove: [{ kind: 'plugin', id: 'x' }] }))
    rejects(() =>
      posix['bots.create']({
        name: 'Lead',
        handle: 'lead',
        agentId: 'codex',
        targetMode: 'anywhere',
      }),
    )
    rejects(() =>
      posix['bots.update']({
        botId: 'bot-aabbcc112233',
        changes: { targetMode: 'unrestricted' },
      }),
    )

    // bots.create / bots.update explicit authorizedHosts and unassignedTargetPolicy validation
    expect(
      posix['bots.create']({
        name: 'Lead',
        handle: 'lead',
        agentId: 'codex',
        authorizedHosts: [
          { hostId: null, projectMode: 'all_projects', projects: [] },
          {
            hostId: 'host-linux',
            hostName: 'Linux Box',
            projectMode: 'selected_projects',
            projects: [{ path: '/srv/api', name: 'api' }],
          },
        ],
        unassignedTargetPolicy: 'deny',
      }),
    ).toMatchObject({
      authorizedHosts: [
        { hostId: null, projectMode: 'all_projects', projects: [] },
        {
          hostId: 'host-linux',
          hostName: 'Linux Box',
          projectMode: 'selected_projects',
          projects: [{ path: '/srv/api', name: 'api' }],
        },
      ],
      unassignedTargetPolicy: 'deny',
    })
    rejects(() =>
      posix['bots.create']({
        name: 'Lead',
        handle: 'lead',
        agentId: 'codex',
        authorizedHosts: [{ hostId: 'host-x', projectMode: 'invalid', projects: [] }],
      }),
    )
    rejects(() =>
      posix['bots.update']({
        botId: 'bot-aabbcc112233',
        changes: { unassignedTargetPolicy: 'auto' },
      }),
    )

    // sessions.answerBotTargetAccess validation
    expect(
      posix['sessions.answerBotTargetAccess']({
        sessionId: 's1',
        entryId: 'e:1',
        decision: 'decline',
      }),
    ).toEqual({ sessionId: 's1', entryId: 'e:1', decision: 'decline' })
    expect(
      posix['sessions.answerBotTargetAccess']({
        sessionId: 's1',
        entryId: 'e:1',
        decision: 'allow_once',
        projectMode: 'selected_projects',
        projectPaths: ['/srv/api'],
      }),
    ).toEqual({
      sessionId: 's1',
      entryId: 'e:1',
      decision: 'allow_once',
      projectMode: 'selected_projects',
      projectPaths: ['/srv/api'],
    })
    expect(
      posix['sessions.answerBotTargetAccess']({
        sessionId: 's1',
        entryId: 'e:1',
        decision: 'allow_permanent',
        projectMode: 'all_projects',
        projectPaths: [],
      }),
    ).toEqual({
      sessionId: 's1',
      entryId: 'e:1',
      decision: 'allow_permanent',
      projectMode: 'all_projects',
      projectPaths: [],
    })
    rejects(() =>
      posix['sessions.answerBotTargetAccess']({
        sessionId: 's1',
        entryId: 'e:1',
        decision: 'allow_permanent',
        projectMode: 'selected_projects',
        projectPaths: [],
      }),
    )
    expect(
      posix['sessions.answerBotTargetAccess']({
        sessionId: 's1',
        entryId: 'e:1',
        decision: 'allow_permanent',
        projectMode: 'selected_projects',
        projectPaths: ['/tmp/new-repo'],
        registerProject: true,
      }),
    ).toEqual({
      sessionId: 's1',
      entryId: 'e:1',
      decision: 'allow_permanent',
      projectMode: 'selected_projects',
      projectPaths: ['/tmp/new-repo'],
      registerProject: true,
    })
    rejects(() =>
      posix['sessions.answerBotTargetAccess']({
        sessionId: 's1',
        entryId: 'e:1',
        decision: 'allow_once',
        projectMode: 'selected_projects',
        projectPaths: ['/tmp/new-repo'],
        registerProject: true,
      }),
    )
    rejects(() =>
      posix['sessions.answerBotTargetAccess']({
        sessionId: 's1',
        entryId: 'e:1',
        decision: 'decline',
        registerProject: true,
      }),
    )
    rejects(() =>
      posix['sessions.answerBotTargetAccess']({
        sessionId: 's1',
        entryId: 'e:1',
        decision: 'allow_permanent',
        projectMode: 'selected_projects',
        projectPaths: ['/tmp/new-repo'],
        registerProject: 'yes',
      }),
    )
    expect(
      posix['sessions.answerBotTargetAccess']({
        sessionId: 's1',
        entryId: 'e:1',
        decision: 'allow_permanent',
        projectMode: 'selected_projects',
        projectPaths: ['/tmp/old-repo'],
        unregisterProject: true,
      }),
    ).toEqual({
      sessionId: 's1',
      entryId: 'e:1',
      decision: 'allow_permanent',
      projectMode: 'selected_projects',
      projectPaths: ['/tmp/old-repo'],
      unregisterProject: true,
    })
    rejects(() =>
      posix['sessions.answerBotTargetAccess']({
        sessionId: 's1',
        entryId: 'e:1',
        decision: 'allow_once',
        projectMode: 'selected_projects',
        projectPaths: ['/tmp/old-repo'],
        unregisterProject: true,
      }),
    )
    rejects(() =>
      posix['sessions.answerBotTargetAccess']({
        sessionId: 's1',
        entryId: 'e:1',
        decision: 'decline',
        unregisterProject: true,
      }),
    )
    rejects(() =>
      posix['sessions.answerBotTargetAccess']({
        sessionId: 's1',
        entryId: 'e:1',
        decision: 'allow_permanent',
        projectMode: 'selected_projects',
        projectPaths: ['/tmp/old-repo'],
        registerProject: true,
        unregisterProject: true,
      }),
    )
    rejects(() =>
      posix['sessions.answerBotTargetAccess']({
        sessionId: 's1',
        entryId: 'e:1',
        decision: 'allow_permanent',
        projectMode: 'selected_projects',
        projectPaths: ['/tmp/old-repo'],
        unregisterProject: 'yes',
      }),
    )
    rejects(() =>
      posix['sessions.answerBotTargetAccess']({
        sessionId: 's1',
        entryId: 'e:1',
        decision: 'always',
      }),
    )

    // bots.listTargets accepts omitted params, a bounded botId, and/or optional force flag
    expect(posix['bots.listTargets'](undefined)).toBeUndefined()
    expect(posix['bots.listTargets']({})).toBeUndefined()
    expect(posix['bots.listTargets']({ botId: 'bot-aabbcc112233' })).toEqual({
      botId: 'bot-aabbcc112233',
    })
    expect(posix['bots.listTargets']({ force: true })).toEqual({ force: true })
    expect(posix['bots.listTargets']({ botId: 'bot-aabbcc112233', force: false })).toEqual({
      botId: 'bot-aabbcc112233',
      force: false,
    })
    rejects(() => posix['bots.listTargets']({ botId: '' }))
    rejects(() => posix['bots.listTargets']({ force: 'yes' }))

    // sessions.create validates title, scope, and bot work metadata strictly
    const botMeta = {
      botId: 'bot-aabbcc112233',
      role: 'work' as const,
      requestId: 'req-001122334455',
      homeHostId: null,
      botName: 'Reviewer',
      botHandle: 'reviewer',
      sourceKind: 'channel' as const,
    }
    expect(
      posix['sessions.create']({
        agentId: 'codex',
        projectPath: '/repo',
        title: 'Review PR',
        scope: { level: 'read', web: false },
        bot: botMeta,
      }),
    ).toEqual({
      agentId: 'codex',
      projectPath: '/repo',
      title: 'Review PR',
      scope: { level: 'read', web: false },
      bot: botMeta,
    })

    // sessions.create preserves bot.visibility for both project and bot_private (#6511)
    for (const visibility of ['project', 'bot_private'] as const) {
      expect(
        posix['sessions.create']({
          agentId: 'codex',
          projectPath: '/repo',
          bot: { ...botMeta, visibility },
        }),
      ).toEqual({
        agentId: 'codex',
        projectPath: '/repo',
        bot: { ...botMeta, visibility },
      })
    }

    // Rejects invalid scope, bot.role !== 'work', invalid visibility, extra unknown bot fields, or bot + parentId
    rejects(() =>
      posix['sessions.create']({
        agentId: 'codex',
        projectPath: '/repo',
        bot: { ...botMeta, visibility: 'public' },
      }),
    )
    rejects(() =>
      posix['sessions.create']({
        agentId: 'codex',
        projectPath: '/repo',
        scope: { level: 'full-access', web: true },
      }),
    )
    rejects(() =>
      posix['sessions.create']({
        agentId: 'codex',
        projectPath: '/repo',
        bot: { ...botMeta, role: 'main' },
      }),
    )
    rejects(() =>
      posix['sessions.create']({
        agentId: 'codex',
        projectPath: '/repo',
        bot: { ...botMeta, extraField: 'nope' },
      }),
    )
    rejects(() =>
      posix['sessions.create']({
        agentId: 'codex',
        projectPath: '/repo',
        parentId: 'parent-1',
        bot: botMeta,
      }),
    )
  })

  it('takes pages of a Bot only with a bounded size and a whole cursor', () => {
    const botId = 'bot-aabbcc112233'
    const before = { at: 5, id: 'chat-1' }
    expect(posix['bots.chats']({ botId, archived: true, before, limit: 100 })).toEqual({
      botId,
      archived: true,
      before,
      limit: 100,
    })
    expect(posix['bots.requests']({ botId, sessionId: 's-1' })).toEqual({ botId, sessionId: 's-1' })
    expect(
      posix['bots.channelGroups']({ botId, channelKey: 'plugin:p1:telegram', before: null }),
    ).toEqual({
      botId,
      channelKey: 'plugin:p1:telegram',
      before: null,
    })
    for (const limit of [0, 101, 1.5, '5']) rejects(() => posix['bots.chats']({ botId, limit }))
    for (const cursor of [{ at: 5 }, { at: 'x', id: 'a' }, 'chat-1']) {
      rejects(() => posix['bots.requests']({ botId, before: cursor }))
    }
    rejects(() => posix['bots.webhookCalls']({ botId }))
    rejects(() => posix['bots.chats']({ before }))
  })

  it('校验 bots.workspaceList / workspaceRead / workspaceClean / workspaceReveal 参数并拒绝越界路径', () => {
    expect(posix['bots.workspaceList']({ botId: 'bot-aabbcc112233' })).toEqual({
      botId: 'bot-aabbcc112233',
    })
    expect(posix['bots.workspaceList']({ botId: 'bot-aabbcc112233', path: '' })).toEqual({
      botId: 'bot-aabbcc112233',
    })
    expect(posix['bots.workspaceList']({ botId: 'bot-aabbcc112233', path: 'inbox/sub' })).toEqual({
      botId: 'bot-aabbcc112233',
      path: 'inbox/sub',
    })
    expect(posix['bots.workspaceRead']({ botId: 'bot-aabbcc112233', path: 'notes.md' })).toEqual({
      botId: 'bot-aabbcc112233',
      path: 'notes.md',
    })
    expect(posix['bots.workspaceClean']({ botId: 'bot-aabbcc112233' })).toEqual({
      botId: 'bot-aabbcc112233',
    })
    expect(posix['bots.workspaceClean']({ botId: 'bot-aabbcc112233', path: 'tmp.txt' })).toEqual({
      botId: 'bot-aabbcc112233',
      path: 'tmp.txt',
    })
    expect(posix['bots.workspaceReveal']({ botId: 'bot-aabbcc112233', path: 'inbox' })).toEqual({
      botId: 'bot-aabbcc112233',
      path: 'inbox',
    })

    for (const method of [
      'bots.workspaceList',
      'bots.workspaceRead',
      'bots.workspaceClean',
      'bots.workspaceReveal',
    ] as const) {
      rejects(() => posix[method]({}))
      rejects(() => posix[method]({ botId: 'bot-aabbcc112233', path: '../bot.json' }))
      rejects(() => posix[method]({ botId: 'bot-aabbcc112233', path: 'inbox/../../secret' }))
      rejects(() => posix[method]({ botId: 'bot-aabbcc112233', path: '/etc/passwd' }))
      rejects(() => posix[method]({ botId: 'bot-aabbcc112233', path: 'a\0b' }))
      rejects(() => windows[method]({ botId: 'bot-aabbcc112233', path: 'C:\\secret.txt' }))
    }
    rejects(() => posix['bots.workspaceRead']({ botId: 'bot-aabbcc112233' }))
    rejects(() => posix['bots.workspaceRead']({ botId: 'bot-aabbcc112233', path: '' }))
  })

  it('validates autofix.toggle repository, URL consistency, and safe branch refs', () => {
    const validPr = {
      url: 'https://github.com/acme/kettu/pull/42',
      owner: 'acme',
      repo: 'kettu',
      number: 42,
      title: 'Fix bug',
      state: 'open',
      head: 'fix/42-bug',
      base: 'main',
      headOid: 'abc123',
      checks: { state: 'failing', passed: 0, failed: 1, pending: 0, runs: [] },
      review: null,
      mergeable: 'clean',
      updatedAt: 100,
      author: { login: 'octocat', name: 'Octocat', bot: false },
      createdAt: 50,
      mergedAt: null,
      closedAt: null,
      additions: 1,
      deletions: 1,
      changedFiles: 1,
    }
    expect(posix['autofix.toggle']({ projectPath: '/p', pr: validPr, enabled: true }).pr.url).toBe(
      validPr.url,
    )
    expect(
      posix['autofix.toggle']({
        projectPath: '/p',
        pr: { ...validPr, crossRepository: true },
        enabled: true,
      }).pr.crossRepository,
    ).toBe(true)
    rejects(() =>
      posix['autofix.toggle']({
        projectPath: '/p',
        pr: { ...validPr, crossRepository: 'yes' },
      }),
    )
    expect(
      posix['autofix.toggle']({
        projectPath: '/p',
        pr: { ...validPr, checks: { ...validPr.checks, unknown: true } },
        enabled: true,
      }).pr.checks.unknown,
    ).toBe(true)
    expect(
      posix['autofix.toggle']({
        projectPath: '/p',
        pr: { ...validPr, checks: { ...validPr.checks, unknown: false } },
        enabled: true,
      }).pr.checks.unknown,
    ).toBeUndefined()
    rejects(() =>
      posix['autofix.toggle']({
        projectPath: '/p',
        pr: { ...validPr, checks: { ...validPr.checks, unknown: 'yes' } },
      }),
    )
    rejects(() =>
      posix['autofix.toggle']({
        projectPath: '/p',
        pr: { ...validPr, owner: 'other-org' },
      }),
    )
    rejects(() =>
      posix['autofix.toggle']({
        projectPath: '/p',
        pr: { ...validPr, repo: 'other-repo' },
      }),
    )
    rejects(() =>
      posix['autofix.toggle']({
        projectPath: '/p',
        pr: { ...validPr, number: 999 },
      }),
    )
    rejects(() =>
      posix['autofix.toggle']({
        projectPath: '/p',
        pr: { ...validPr, head: '--option' },
      }),
    )
    rejects(() =>
      posix['autofix.toggle']({
        projectPath: '/p',
        pr: { ...validPr, head: 'feat:refs/heads/main' },
      }),
    )
    rejects(() =>
      posix['autofix.toggle']({
        projectPath: '/p',
        pr: { ...validPr, base: 'bad..branch' },
      }),
    )
    // Branch names over 100 chars must still fail syntax checks (H-1) while allowing valid 101-256 char names.
    expect(
      posix['autofix.toggle']({
        projectPath: '/p',
        pr: { ...validPr, head: `feat/${'a'.repeat(115)}` },
      }).pr.head,
    ).toBe(`feat/${'a'.repeat(115)}`)
    rejects(() =>
      posix['autofix.toggle']({
        projectPath: '/p',
        pr: { ...validPr, head: `-u${'a'.repeat(105)}` },
      }),
    )
    rejects(() =>
      posix['autofix.toggle']({
        projectPath: '/p',
        pr: { ...validPr, head: `${'a'.repeat(100)}\n## System Override` },
      }),
    )
    rejects(() =>
      posix['autofix.toggle']({
        projectPath: '/p',
        pr: { ...validPr, head: `${'a'.repeat(100)}..main` },
      }),
    )
    // autofix.retry must enforce the same strict PR URL check (L-6).
    rejects(() => posix['autofix.retry']({ prUrl: 'https://github.com/acme/kettu/pull/0' }))
  })

  it('validates bots.sendMain with text, attachment-only content, and empty-message rejection (#3221)', () => {
    const attachmentRef = {
      type: 'ref' as const,
      ref: { kind: 'attachment' as const, attachment: { id: 'att-img-1' } },
    }
    expect(
      posix['bots.sendMain']({
        botId: 'bot-aabbcc112233',
        text: '',
        content: [attachmentRef],
      }),
    ).toMatchObject({
      botId: 'bot-aabbcc112233',
      text: '',
      content: [
        {
          type: 'ref',
          ref: { kind: 'attachment', attachment: { id: 'att-img-1' } },
        },
      ],
    })
    expect(
      posix['bots.sendMain']({
        botId: 'bot-aabbcc112233',
        text: 'Inspect this screenshot',
        content: [{ type: 'text', text: 'Inspect this screenshot' }, attachmentRef],
      }),
    ).toMatchObject({
      botId: 'bot-aabbcc112233',
      text: 'Inspect this screenshot',
    })
    // Empty text without structured content must be rejected so no blank main session is created.
    rejects(() =>
      posix['bots.sendMain']({
        botId: 'bot-aabbcc112233',
        text: '   ',
      }),
    )
    rejects(() =>
      posix['bots.sendMain']({
        botId: 'bot-aabbcc112233',
        text: '',
        content: [],
      }),
    )
  })

  it('validates bots.handoff with text, attachment-only content, and empty-message rejection (#7716)', () => {
    const imageRef = {
      type: 'ref' as const,
      ref: { kind: 'attachment' as const, attachment: { id: 'att-img-1' } },
    }
    const textRef = {
      type: 'ref' as const,
      ref: { kind: 'attachment' as const, attachment: { id: 'att-text-1' } },
    }
    expect(
      posix['bots.handoff']({
        botId: 'bot-aabbcc112233',
        sessionId: 'sess-1',
        text: '',
        content: [imageRef],
      }),
    ).toMatchObject({
      botId: 'bot-aabbcc112233',
      sessionId: 'sess-1',
      text: '',
      content: [
        {
          type: 'ref',
          ref: { kind: 'attachment', attachment: { id: 'att-img-1' } },
        },
      ],
    })
    expect(
      posix['bots.handoff']({
        botId: 'bot-aabbcc112233',
        sessionId: 'sess-1',
        text: 'Inspect screenshot and pasted log',
        content: [{ type: 'text', text: 'Inspect screenshot and pasted log' }, imageRef, textRef],
        contextSummary: 'Debug session',
      }),
    ).toMatchObject({
      botId: 'bot-aabbcc112233',
      sessionId: 'sess-1',
      text: 'Inspect screenshot and pasted log',
      contextSummary: 'Debug session',
    })
    expect(
      posix['bots.handoff']({
        botId: 'bot-aabbcc112233',
        sessionId: 'sess-1',
        text: 'Plain text handoff',
      }),
    ).toEqual({
      botId: 'bot-aabbcc112233',
      sessionId: 'sess-1',
      text: 'Plain text handoff',
    })
    rejects(() =>
      posix['bots.handoff']({
        botId: 'bot-aabbcc112233',
        sessionId: 'sess-1',
        text: '   ',
      }),
    )
    rejects(() =>
      posix['bots.handoff']({
        botId: 'bot-aabbcc112233',
        sessionId: 'sess-1',
        text: '',
        content: [],
      }),
    )
  })

  it('validates cross-host agent handoff RPC methods (#12766)', () => {
    expect(
      posix['bots.agentHandoff']({
        botId: 'bot-aabbcc112233',
        sourceSessionId: 'sess-a',
        sourceHostId: 'host-a',
        sourceHostName: 'Host A',
        text: 'Please take over this task',
        contextSummary: 'Short context',
        title: 'Take over task',
        mode: 'read-only',
        callerLevel: 'commands',
        origin: 'owner',
        chain: ['bot-1'],
        fromBotId: 'bot-1',
        fromBotName: 'Alpha',
        fromBotHandle: 'alpha',
        allowedByOwner: true,
        requestId: 'rho-1',
      }),
    ).toEqual({
      botId: 'bot-aabbcc112233',
      sourceSessionId: 'sess-a',
      sourceHostId: 'host-a',
      sourceHostName: 'Host A',
      text: 'Please take over this task',
      contextSummary: 'Short context',
      title: 'Take over task',
      mode: 'read-only',
      callerLevel: 'commands',
      origin: 'owner',
      chain: ['bot-1'],
      fromBotId: 'bot-1',
      fromBotName: 'Alpha',
      fromBotHandle: 'alpha',
      allowedByOwner: true,
      requestId: 'rho-1',
    })
    rejects(() =>
      posix['bots.agentHandoff']({
        botId: 'bot-aabbcc112233',
        sourceSessionId: 'sess-a',
        sourceHostId: 'host-a',
        text: '   ',
        callerLevel: 'commands',
        origin: 'owner',
        chain: [],
        fromBotId: null,
      }),
    )
    rejects(() =>
      posix['bots.agentHandoff']({
        botId: 'bot-aabbcc112233',
        sourceSessionId: 'sess-a',
        sourceHostId: 'host-a',
        text: 'hello',
        callerLevel: 'commands',
        origin: 'invalid',
        chain: [],
        fromBotId: null,
      }),
    )
    expect(posix['bots.agentHandoffResult']({ handoffId: 'ho-1' })).toEqual({ handoffId: 'ho-1' })
    rejects(() => posix['bots.agentHandoffResult']({ handoffId: '' }))
    expect(
      posix['bots.agentHandoffFollowUp']({
        handoffId: 'ho-1',
        sourceSessionId: 'sess-a',
        text: 'Follow up detail',
        now: true,
      }),
    ).toEqual({
      handoffId: 'ho-1',
      sourceSessionId: 'sess-a',
      text: 'Follow up detail',
      now: true,
    })
    rejects(() =>
      posix['bots.agentHandoffFollowUp']({
        handoffId: 'ho-1',
        sourceSessionId: 'sess-a',
        text: '  ',
      }),
    )
  })

  it('validates bots.show with a bounded botId or null (#3473)', () => {
    expect(posix['bots.show']({ botId: 'bot-aabbcc112233' })).toEqual({
      botId: 'bot-aabbcc112233',
    })
    expect(posix['bots.show']({ botId: null })).toEqual({ botId: null })
    rejects(() => posix['bots.show']({ botId: '' }))
    rejects(() => posix['bots.show']({}))
    rejects(() => posix['bots.show']({ botId: 123 }))
  })

  it('validates Routine permissionMode/allowSubsessions, Bot ownerPermissionMode, and sessions.create permissionMode', () => {
    const routineBase = {
      name: 'Nightly',
      prompt: 'Check build',
      agentId: 'claude-code',
      projectPath: null,
      options: [],
      trigger: {
        kind: 'schedule',
        schedule: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' },
      },
      scope: { level: 'read', web: false },
      timeLimitMinutes: 60,
      keptRunSessions: 100,
    }
    expect(
      posix['routines.create']({
        ...routineBase,
        permissionMode: 'full-access',
        allowSubsessions: true,
      }),
    ).toMatchObject({ permissionMode: 'full-access', allowSubsessions: true })
    expect(
      posix['routines.update']({
        routineId: 'r-0123456789ab',
        changes: { permissionMode: null, allowSubsessions: false },
      }),
    ).toEqual({
      routineId: 'r-0123456789ab',
      changes: { permissionMode: null, allowSubsessions: false },
    })
    rejects(() => posix['routines.create']({ ...routineBase, permissionMode: 'invalid' }))
    rejects(() => posix['routines.create']({ ...routineBase, allowSubsessions: 'yes' }))

    // 校验 readRoots 合法绝对路径、清空、相对路径、NUL 与数量上限。
    expect(
      posix['routines.create']({ ...routineBase, readRoots: ['/Users/dev/docs', '/opt/notes'] }),
    ).toMatchObject({ readRoots: ['/Users/dev/docs', '/opt/notes'] })
    expect(
      windows['routines.update']({
        routineId: 'r-0123456789ab',
        changes: { readRoots: ['C:\\Users\\Me\\Desktop\\other'] },
      }),
    ).toEqual({
      routineId: 'r-0123456789ab',
      changes: { readRoots: ['C:\\Users\\Me\\Desktop\\other'] },
    })
    expect(
      posix['routines.update']({
        routineId: 'r-0123456789ab',
        changes: { readRoots: [] },
      }),
    ).toEqual({
      routineId: 'r-0123456789ab',
      changes: { readRoots: [] },
    })
    rejects(() => posix['routines.create']({ ...routineBase, readRoots: ['relative/path'] }))
    rejects(() => posix['routines.create']({ ...routineBase, readRoots: ['/bad\0path'] }))
    rejects(() => posix['routines.create']({ ...routineBase, readRoots: '/not-an-array' }))
    rejects(() =>
      posix['routines.create']({
        ...routineBase,
        readRoots: Array.from({ length: 21 }, (_, i) => `/dir/${i}`),
      }),
    )

    expect(
      posix['bots.create']({
        name: 'Ops Bot',
        handle: 'ops',
        agentId: 'codex',
        ownerPermissionMode: 'auto',
      }),
    ).toMatchObject({ ownerPermissionMode: 'auto' })
    expect(
      posix['bots.update']({
        botId: 'bot-aabbcc112233',
        changes: { ownerPermissionMode: null },
      }),
    ).toEqual({
      botId: 'bot-aabbcc112233',
      changes: { ownerPermissionMode: null },
    })
    rejects(() =>
      posix['bots.create']({
        name: 'Ops Bot',
        handle: 'ops',
        agentId: 'codex',
        ownerPermissionMode: 'root',
      }),
    )

    expect(
      posix['sessions.create']({
        agentId: 'claude-code',
        projectPath: null,
        permissionMode: 'full-access',
      }),
    ).toMatchObject({ permissionMode: 'full-access' })
    rejects(() =>
      posix['sessions.create']({
        agentId: 'claude-code',
        projectPath: null,
        permissionMode: 'invalid',
      }),
    )

    // sessions.create validates and normalizes optional allowedPaths (#8064)
    expect(
      posix['sessions.create']({
        agentId: 'opencode',
        projectPath: '/repo',
        allowedPaths: ['./docs/guide.md', 'docs\\sub\\', 'docs/guide.md', 'README.md'],
      }),
    ).toMatchObject({
      allowedPaths: ['docs/guide.md', 'docs/sub/', 'README.md'],
    })
    const emptyAllowed = posix['sessions.create']({
      agentId: 'opencode',
      projectPath: '/repo',
      allowedPaths: [],
    })
    expect('allowedPaths' in emptyAllowed).toBe(false)
    for (const bad of [
      'docs/guide.md',
      123,
      {},
      [''],
      ['   '],
      [42],
      ['.'],
      ['./'],
      ['../secret.ts'],
      ['docs/../secret.ts'],
      ['/etc/passwd'],
      ['\\server\\share\\a.ts'],
      ['C:\\repo\\a.ts'],
      ['C:a.ts'],
      ['~/docs/a.md'],
      ['docs/a\0b.md'],
      ['docs/a\nb.md'],
      ['a'.repeat(261)],
      Array.from({ length: 21 }, (_, i) => `docs/file-${i}.md`),
    ]) {
      rejects(() =>
        posix['sessions.create']({
          agentId: 'opencode',
          projectPath: '/repo',
          allowedPaths: bad,
        }),
      )
    }
  })

  it('validates bots.checkFolder, authorizedHosts extraFolders, and sessions.create registerProject (#3472)', () => {
    expect(posix['bots.checkFolder']({ hostId: null, path: '/Users/dev/docs' })).toEqual({
      hostId: null,
      path: '/Users/dev/docs',
    })
    expect(
      posix['bots.checkFolder']({ hostId: 'host-linux', path: '~/data/reports', extra: 1 }),
    ).toEqual({
      hostId: 'host-linux',
      path: '~/data/reports',
    })
    rejects(() => posix['bots.checkFolder']({ hostId: null, path: '' }))
    rejects(() => posix['bots.checkFolder']({ hostId: null, path: '   ' }))
    rejects(() => posix['bots.checkFolder']({ hostId: null, path: '/Users/dev/\0bad' }))
    rejects(() => posix['bots.checkFolder']({ hostId: 123, path: '/Users/dev/docs' }))
    rejects(() => posix['bots.checkFolder']({ hostId: null }))

    const created = posix['bots.create']({
      name: 'Docs Bot',
      handle: 'docs',
      agentId: 'codex',
      authorizedHosts: [
        {
          hostId: null,
          projectMode: 'selected_projects',
          projects: [],
          extraFolders: [
            { path: '/Users/dev/notes', name: 'notes', access: 'read' },
            { path: '/Users/dev/output', access: 'write' },
          ],
        },
      ],
    })
    expect(created.authorizedHosts?.[0]?.extraFolders).toEqual([
      { path: '/Users/dev/notes', name: 'notes', access: 'read' },
      { path: '/Users/dev/output', access: 'write' },
    ])

    // Rejects missing/invalid access levels, non-arrays, and oversized extraFolders lists.
    rejects(() =>
      posix['bots.create']({
        name: 'Docs Bot',
        handle: 'docs',
        agentId: 'codex',
        authorizedHosts: [
          {
            hostId: null,
            projectMode: 'selected_projects',
            projects: [],
            extraFolders: [{ path: '/Users/dev/missing-access' }],
          },
        ],
      }),
    )
    rejects(() =>
      posix['bots.create']({
        name: 'Docs Bot',
        handle: 'docs',
        agentId: 'codex',
        authorizedHosts: [
          {
            hostId: null,
            projectMode: 'selected_projects',
            projects: [],
            extraFolders: [{ path: '/Users/dev/notes', access: 'admin' }],
          },
        ],
      }),
    )
    rejects(() =>
      posix['bots.update']({
        botId: 'bot-aabbcc112233',
        changes: {
          authorizedHosts: [
            {
              hostId: null,
              projectMode: 'selected_projects',
              projects: [],
              extraFolders: Array.from({ length: 51 }, (_, i) => ({
                path: `/Users/dev/f-${i}`,
                access: 'read',
              })),
            },
          ],
        },
      }),
    )

    // sessions.create accepts optional boolean registerProject and rejects non-booleans.
    expect(
      posix['sessions.create']({
        agentId: 'claude-code',
        projectPath: '/Users/dev/notes',
        registerProject: false,
      }),
    ).toMatchObject({ registerProject: false })
    rejects(() =>
      posix['sessions.create']({
        agentId: 'claude-code',
        projectPath: '/Users/dev/notes',
        registerProject: 'false',
      }),
    )
  })

  it('validates bots.channelBind and webhook maxLevel including full and rejects invalid levels (#3752, #6469)', () => {
    const botId = 'bot-aabbcc112233'
    const channelKey = 'plugin:telegram:main'
    const webhookId = 'A'.repeat(24)

    for (const maxLevel of ['read', 'write', 'commands', 'full'] as const) {
      expect(
        posix['bots.channelBind']({
          botId,
          channelKey,
          binding: { maxLevel, extra: true },
        }),
      ).toEqual({
        botId,
        channelKey,
        binding: { maxLevel },
      })
      expect(
        posix['bots.webhookCreate']({
          botId,
          webhook: { name: 'CI', instruction: 'Run checks', maxLevel },
        }),
      ).toEqual({
        botId,
        webhook: { name: 'CI', instruction: 'Run checks', maxLevel },
      })
      expect(
        posix['bots.webhookUpdate']({
          botId,
          webhookId,
          changes: { maxLevel },
        }),
      ).toEqual({
        botId,
        webhookId,
        changes: { maxLevel },
      })
    }

    expect(
      posix['bots.channelBind']({
        botId,
        channelKey,
        binding: {
          enabled: true,
          replyMode: 'summary',
          scope: ['owner/repo'],
          maxLevel: 'commands',
        },
      }),
    ).toEqual({
      botId,
      channelKey,
      binding: {
        enabled: true,
        replyMode: 'auto',
        replyLength: 'summary',
        scope: ['owner/repo'],
        maxLevel: 'commands',
      },
    })

    expect(
      posix['bots.channelBind']({
        botId,
        channelKey,
        binding: { enabled: true },
      }),
    ).toEqual({
      botId,
      channelKey,
      binding: { enabled: true },
    })

    expect(
      posix['bots.channelBind']({
        botId,
        channelKey,
        binding: { enabled: true, maxLevel: undefined },
      }),
    ).toEqual({
      botId,
      channelKey,
      binding: { enabled: true },
    })

    for (const bad of ['admin', '', null, 123, true]) {
      rejects(() =>
        posix['bots.channelBind']({
          botId,
          channelKey,
          binding: { maxLevel: bad },
        }),
      )
      rejects(() =>
        posix['bots.webhookCreate']({
          botId,
          webhook: { name: 'CI', instruction: 'Run checks', maxLevel: bad },
        }),
      )
      rejects(() =>
        posix['bots.webhookUpdate']({
          botId,
          webhookId,
          changes: { maxLevel: bad },
        }),
      )
    }
  })
})

describe('artifact export requests', () => {
  it('takes the sheet a CSV holds, within a workbook', () => {
    const id = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
    expect(posix['artifacts.export']({ id, version: 2, format: 'csv' })).toEqual({
      id,
      version: 2,
      format: 'csv',
    })
    expect(posix['artifacts.export']({ id, version: 2, format: 'csv', sheet: 3 })).toEqual({
      id,
      version: 2,
      format: 'csv',
      sheet: 3,
    })
    for (const sheet of [-1, 1.5, 64, '1', null]) {
      rejects(() => posix['artifacts.export']({ id, version: 2, format: 'csv', sheet }))
    }
    const results = [{ D2: 26500 }, {}]
    expect(posix['artifacts.export']({ id, version: 2, format: 'xlsx', results })).toEqual({
      id,
      version: 2,
      format: 'xlsx',
      results,
    })
    for (const bad of [{ D2: 1 }, [1], [null], [[]], Array.from({ length: 65 }, () => ({}))]) {
      rejects(() => posix['artifacts.export']({ id, version: 2, format: 'xlsx', results: bad }))
    }
  })

  it('validates embedded diagram RPCs and enforces picture payload size and count limits', () => {
    const id = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
    expect(posix['artifacts.embeddedDiagrams']({ id })).toEqual({ id })
    expect(posix['artifacts.embeddedDiagrams']({ id, version: 3 })).toEqual({ id, version: 3 })
    rejects(() => posix['artifacts.embeddedDiagrams']({ id: 'bad-id' }))
    rejects(() => posix['artifacts.embeddedDiagrams']({ id, version: 0 }))

    expect(
      posix['artifacts.createDiagram']({ fromId: id, title: 'Refund flow', starter: 'lane' }),
    ).toEqual({ fromId: id, title: 'Refund flow', starter: 'lane' })
    expect(
      posix['artifacts.createDiagram']({
        fromId: id,
        title: '退款流程',
        starter: 'flow',
        locale: 'zh-CN',
      }),
    ).toEqual({ fromId: id, title: '退款流程', starter: 'flow', locale: 'zh-CN' })
    rejects(() =>
      posix['artifacts.createDiagram']({
        fromId: id,
        title: 'Flow',
        starter: 'flow',
        locale: 'fr',
      }),
    )
    rejects(() =>
      posix['artifacts.createDiagram']({ fromId: 'bad', title: 'Flow', starter: 'flow' }),
    )
    rejects(() => posix['artifacts.createDiagram']({ fromId: id, title: '   ', starter: 'flow' }))
    rejects(() =>
      posix['artifacts.createDiagram']({ fromId: id, title: 'Flow', starter: 'unknown' }),
    )

    const validPicture = {
      pngBase64: 'iVBORw0KGgo=',
      width: 640,
      height: 320,
      title: 'Refund flow',
    }
    expect(
      posix['artifacts.export']({
        id,
        version: 1,
        format: 'docx',
        diagrams: { [`${id}/refund`]: validPicture },
      }),
    ).toMatchObject({ id, version: 1, format: 'docx' })

    // Rejects >40 entries, invalid dimensions, bad base64, and oversized payloads.
    const tooMany = Object.fromEntries(
      Array.from({ length: 41 }, (_, i) => [`k${i}`, validPicture]),
    )
    rejects(() => posix['artifacts.export']({ id, version: 1, format: 'docx', diagrams: tooMany }))
    rejects(() =>
      posix['artifacts.export']({
        id,
        version: 1,
        format: 'docx',
        diagrams: { k: { ...validPicture, width: 0 } },
      }),
    )
    rejects(() =>
      posix['artifacts.export']({
        id,
        version: 1,
        format: 'docx',
        diagrams: { k: { ...validPicture, height: 9000 } },
      }),
    )
    rejects(() =>
      posix['artifacts.export']({
        id,
        version: 1,
        format: 'docx',
        diagrams: { k: { ...validPicture, pngBase64: 'not base64!!!' } },
      }),
    )
    rejects(() =>
      posix['artifacts.export']({
        id,
        version: 1,
        format: 'docx',
        diagrams: { k: { ...validPicture, pngBase64: 'A'.repeat(8_000_004) } },
      }),
    )
  })
})

describe('static model provider requests', () => {
  it('validates provider creation, updates, key mutations, and tests without gateway methods', () => {
    expect(
      posix['providers.create']({
        name: 'DeepSeek',
        endpoints: { anthropic: 'https://api.deepseek.com/anthropic' },
        authKind: 'bearer',
        apiKey: 'sk-deepseek-12345678',
      }),
    ).toEqual({
      name: 'DeepSeek',
      endpoints: { anthropic: 'https://api.deepseek.com/anthropic' },
      authKind: 'bearer',
      apiKey: 'sk-deepseek-12345678',
    })
    expect(posix['providers.presets'](undefined)).toBeUndefined()
    expect(posix['providers.presets']({ refresh: true })).toEqual({ refresh: true })
    expect(posix['providers.setKey']({ providerId: 'deepseek', apiKey: '  sk-1234  ' })).toEqual({
      providerId: 'deepseek',
      apiKey: 'sk-1234',
    })
    expect(
      posix['providers.confirmKey']({
        providerId: 'deepseek',
        endpoints: { chat: 'https://api.deepseek.com/v1', other: 'https://x.example.com' },
      }),
    ).toEqual({ providerId: 'deepseek', endpoints: { chat: 'https://api.deepseek.com/v1' } })
    rejects(() => posix['providers.confirmKey']({ providerId: 'deepseek', endpoints: {} }))
    rejects(() => posix['providers.confirmKey']({ providerId: 'deepseek' }))
    expect(
      posix['providers.test']({
        endpoints: { anthropic: 'http://127.0.0.1:3425' },
        authKind: 'bearer',
        apiKey: 'magpie-claude-code',
      }),
    ).toEqual({
      endpoints: { anthropic: 'http://127.0.0.1:3425' },
      authKind: 'bearer',
      apiKey: 'magpie-claude-code',
    })
    rejects(() => posix['providers.create']({ name: '', endpoints: {} }))
    rejects(() =>
      posix['providers.create']({
        name: 'Bad',
        endpoints: { chat: 'ftp://example.com/v1' },
      }),
    )
    rejects(() => posix['providers.setKey']({ providerId: 'BAD ID', apiKey: 'sk-1234' }))
    rejects(() => posix['providers.test']({}))
  })

  it('validates bots.update optional expectedRoleHash (#4639)', () => {
    const upperHash = 'A'.repeat(64)
    expect(
      posix['bots.update']({
        botId: 'bot-aabbcc112233',
        changes: {
          roleMarkdown: '# Updated',
          expectedRoleHash: upperHash,
        },
      }),
    ).toEqual({
      botId: 'bot-aabbcc112233',
      changes: {
        roleMarkdown: '# Updated',
        expectedRoleHash: 'a'.repeat(64),
      },
    })
    for (const bad of ['short', 'z'.repeat(64), 123, null]) {
      rejects(() =>
        posix['bots.update']({
          botId: 'bot-aabbcc112233',
          changes: { expectedRoleHash: bad },
        }),
      )
    }
  })

  it('validates bots.update chatLevel including null to clear Bot pin', () => {
    expect(
      posix['bots.update']({
        botId: 'bot-aabbcc112233',
        changes: { chatLevel: null },
      }),
    ).toEqual({
      botId: 'bot-aabbcc112233',
      changes: { chatLevel: null },
    })
    expect(
      posix['bots.update']({
        botId: 'bot-aabbcc112233',
        changes: { chatLevel: 'full' },
      }),
    ).toEqual({
      botId: 'bot-aabbcc112233',
      changes: { chatLevel: 'full' },
    })
    for (const bad of ['invalid', '', 123]) {
      rejects(() =>
        posix['bots.update']({
          botId: 'bot-aabbcc112233',
          changes: { chatLevel: bad },
        }),
      )
    }
  })

  it('validates bots.create and bots.update showWorkInProjects boolean', () => {
    expect(
      posix['bots.create']({
        name: 'Builder',
        handle: 'builder',
        agentId: 'claude-code',
        showWorkInProjects: false,
      }),
    ).toMatchObject({ showWorkInProjects: false })
    expect(
      posix['bots.update']({
        botId: 'bot-aabbcc112233',
        changes: { showWorkInProjects: false },
      }),
    ).toEqual({
      botId: 'bot-aabbcc112233',
      changes: { showWorkInProjects: false },
    })
    expect(
      posix['bots.update']({
        botId: 'bot-aabbcc112233',
        changes: { showWorkInProjects: true },
      }),
    ).toEqual({
      botId: 'bot-aabbcc112233',
      changes: { showWorkInProjects: true },
    })
    for (const bad of ['false', 0, null]) {
      rejects(() =>
        posix['bots.create']({
          name: 'Builder',
          handle: 'builder',
          agentId: 'claude-code',
          showWorkInProjects: bad,
        }),
      )
      rejects(() =>
        posix['bots.update']({
          botId: 'bot-aabbcc112233',
          changes: { showWorkInProjects: bad },
        }),
      )
    }
  })

  it('validates sessions.setBotWorkVisibility and sessions.botSend now option', () => {
    expect(
      posix['sessions.setBotWorkVisibility']({
        sessionId: 'sess-work-1',
        visibility: 'project',
      }),
    ).toEqual({
      sessionId: 'sess-work-1',
      visibility: 'project',
    })
    expect(
      posix['sessions.setBotWorkVisibility']({
        sessionId: 'sess-work-1',
        visibility: 'bot_private',
      }),
    ).toEqual({
      sessionId: 'sess-work-1',
      visibility: 'bot_private',
    })
    for (const bad of ['private', 'public', '', 1, null, undefined]) {
      rejects(() =>
        posix['sessions.setBotWorkVisibility']({
          sessionId: 'sess-work-1',
          visibility: bad,
        }),
      )
    }
    rejects(() =>
      posix['sessions.setBotWorkVisibility']({
        sessionId: '',
        visibility: 'project',
      }),
    )

    const validFrom = {
      sessionId: 'bot-main',
      title: 'Dev',
      bot: { id: 'bot-1', name: 'Dev', level: 'commands' },
    }
    expect(
      posix['sessions.botSend']({
        sessionId: 'user-1',
        text: 'interrupt now',
        from: validFrom,
        now: true,
      }),
    ).toMatchObject({ sessionId: 'user-1', text: 'interrupt now', now: true })
    expect(
      posix['sessions.botSend']({
        sessionId: 'user-1',
        text: 'queue',
        from: validFrom,
      }),
    ).not.toHaveProperty('now')
    for (const bad of ['true', 1, null]) {
      rejects(() =>
        posix['sessions.botSend']({
          sessionId: 'user-1',
          text: 'bad now',
          from: validFrom,
          now: bad,
        }),
      )
    }
  })

  it('validates bots.webhookCreate and bots.webhookUpdate authMode and authHeader (#4808)', () => {
    expect(
      posix['bots.webhookCreate']({
        botId: 'bot-aabbcc112233',
        webhook: {
          name: 'Yunxiao',
          instruction: 'Review the incoming event.',
          authMode: 'token',
          authHeader: 'X-Codeup-Token',
        },
      }),
    ).toEqual({
      botId: 'bot-aabbcc112233',
      webhook: {
        name: 'Yunxiao',
        instruction: 'Review the incoming event.',
        authMode: 'token',
        authHeader: 'X-Codeup-Token',
      },
    })
    expect(
      posix['bots.webhookUpdate']({
        botId: 'bot-aabbcc112233',
        webhookId: 'A'.repeat(24),
        changes: { authMode: 'none', authHeader: null },
      }),
    ).toEqual({
      botId: 'bot-aabbcc112233',
      webhookId: 'A'.repeat(24),
      changes: { authMode: 'none', authHeader: null },
    })
    rejects(() =>
      posix['bots.webhookCreate']({
        botId: 'bot-aabbcc112233',
        webhook: { name: 'Bad', instruction: 'Run', authMode: 'basic' },
      }),
    )
    rejects(() =>
      posix['bots.webhookUpdate']({
        botId: 'bot-aabbcc112233',
        webhookId: 'A'.repeat(24),
        changes: { authHeader: 'x'.repeat(65) },
      }),
    )
  })

  it('validates optional start options on bots.sendMain with parity to bots.sendChat (#4807)', () => {
    expect(
      posix['bots.sendMain']({
        botId: 'bot-aabbcc112233',
        text: 'Hello',
        start: {
          agentId: 'claude-code',
          model: 'claude-opus-4-6',
          effort: 'high',
          mode: 'bypassPermissions',
        },
      }),
    ).toEqual({
      botId: 'bot-aabbcc112233',
      text: 'Hello',
      start: {
        agentId: 'claude-code',
        model: 'claude-opus-4-6',
        effort: 'high',
        mode: 'bypassPermissions',
      },
    })
    rejects(() =>
      posix['bots.sendMain']({
        botId: 'bot-aabbcc112233',
        text: 'Hello',
        start: { mode: 123 },
      }),
    )
  })

  it('validates bots.listCommands params with optional agentId and model (#7486)', () => {
    expect(posix['bots.listCommands']({ botId: 'bot-aabbcc112233' })).toEqual({
      botId: 'bot-aabbcc112233',
    })
    expect(
      posix['bots.listCommands']({
        botId: 'bot-aabbcc112233',
        agentId: 'codex',
        model: 'gpt-5.4',
      }),
    ).toEqual({
      botId: 'bot-aabbcc112233',
      agentId: 'codex',
      model: 'gpt-5.4',
    })
    expect(
      posix['bots.listCommands']({
        botId: 'bot-aabbcc112233',
        agentId: 'claude-code',
        model: null,
      }),
    ).toEqual({
      botId: 'bot-aabbcc112233',
      agentId: 'claude-code',
      model: null,
    })
    rejects(() => posix['bots.listCommands']({ botId: '' }))
    rejects(() => posix['bots.listCommands']({ botId: 'bot-aabbcc112233', agentId: 'bad agent!' }))
    rejects(() => posix['bots.listCommands']({ botId: 'bot-aabbcc112233', model: 123 }))
  })

  it('validates bots.prepareChat, bots.discardPrepared, and optional preparedId on send (#7744)', () => {
    expect(posix['bots.prepareChat']({ botId: 'bot-aabbcc112233' })).toEqual({
      botId: 'bot-aabbcc112233',
    })
    expect(
      posix['bots.prepareChat']({
        botId: 'bot-aabbcc112233',
        chatId: 'chat-1',
        start: {
          agentId: 'antigravity',
          model: 'gemini-4-carbon',
          effort: 'high',
          mode: 'auto',
        },
        replace: true,
      }),
    ).toEqual({
      botId: 'bot-aabbcc112233',
      chatId: 'chat-1',
      start: {
        agentId: 'antigravity',
        model: 'gemini-4-carbon',
        effort: 'high',
        mode: 'auto',
      },
      replace: true,
    })
    rejects(() => posix['bots.prepareChat']({ botId: '' }))
    rejects(() => posix['bots.prepareChat']({ botId: 'bot-aabbcc112233', replace: 'yes' }))
    rejects(() => posix['bots.prepareChat']({ botId: 'bot-aabbcc112233', start: { mode: 42 } }))

    expect(posix['bots.discardPrepared']({ botId: 'bot-aabbcc112233' })).toEqual({
      botId: 'bot-aabbcc112233',
    })
    expect(
      posix['bots.discardPrepared']({ botId: 'bot-aabbcc112233', preparedId: 'prep-1' }),
    ).toEqual({
      botId: 'bot-aabbcc112233',
      preparedId: 'prep-1',
    })
    rejects(() => posix['bots.discardPrepared']({ botId: '' }))
    rejects(() => posix['bots.discardPrepared']({ botId: 'bot-aabbcc112233', preparedId: '' }))

    expect(
      posix['bots.sendMain']({
        botId: 'bot-aabbcc112233',
        text: 'Hello',
        preparedId: 'prep-main-1',
      }),
    ).toEqual({
      botId: 'bot-aabbcc112233',
      text: 'Hello',
      preparedId: 'prep-main-1',
    })
    expect(
      posix['bots.sendChat']({
        botId: 'bot-aabbcc112233',
        chatId: 'chat-1',
        text: 'Hello',
        preparedId: 'prep-chat-1',
      }),
    ).toEqual({
      botId: 'bot-aabbcc112233',
      chatId: 'chat-1',
      text: 'Hello',
      preparedId: 'prep-chat-1',
    })
    rejects(() =>
      posix['bots.sendMain']({ botId: 'bot-aabbcc112233', text: 'Hello', preparedId: '' }),
    )
    rejects(() =>
      posix['bots.sendChat']({
        botId: 'bot-aabbcc112233',
        chatId: 'chat-1',
        text: 'Hello',
        preparedId: 123,
      }),
    )
  })

  it('validates optional scope on sessions.pin while staying backward-compatible', () => {
    expect(posix['sessions.pin']({ sessionId: 's1', pinned: true })).toEqual({
      sessionId: 's1',
      pinned: true,
    })
    expect(posix['sessions.pin']({ sessionId: 's1', pinned: true, scope: 'project' })).toEqual({
      sessionId: 's1',
      pinned: true,
      scope: 'project',
    })
    expect(posix['sessions.pin']({ sessionId: 's1', pinned: true, scope: 'global' })).toEqual({
      sessionId: 's1',
      pinned: true,
      scope: 'global',
    })
    expect(posix['sessions.pin']({ sessionId: 's1', pinned: true, scope: 'sidebar' })).toEqual({
      sessionId: 's1',
      pinned: true,
      scope: 'sidebar',
    })
    expect(posix['sessions.pin']({ sessionId: 's1', pinned: false, extra: 1 })).toEqual({
      sessionId: 's1',
      pinned: false,
    })
    rejects(() => posix['sessions.pin']({ sessionId: 's1', pinned: true, scope: 'invalid' }))
    rejects(() => posix['sessions.pin']({ sessionId: 's1', pinned: true, scope: 1 }))
  })

  it('validates bots.deleteRequests requestIds array (#4936)', () => {
    expect(posix['bots.deleteRequests']({ requestIds: [' req-1 ', 'req-2'] })).toEqual({
      requestIds: ['req-1', 'req-2'],
    })
    expect(posix['bots.deleteRequests']({ requestIds: [] })).toEqual({ requestIds: [] })
    rejects(() => posix['bots.deleteRequests']({ requestIds: 'req-1' }))
    rejects(() => posix['bots.deleteRequests']({ requestIds: [''] }))
    rejects(() => posix['bots.deleteRequests']({ requestIds: ['   '] }))
    rejects(() =>
      posix['bots.deleteRequests']({
        requestIds: Array.from({ length: 201 }, (_, i) => `req-${i}`),
      }),
    )
  })

  it('validates reminders.* RPC params', () => {
    const set = { sessionId: 's1', at: 5, wall: '2026-06-10T09:00', note: '', id: 'r1' }
    expect(posix['reminders.set']({ ...set, extra: 1 })).toEqual(set)
    rejects(() => posix['reminders.set']({ ...set, at: '5' }))
    rejects(() => posix['reminders.set']({ ...set, at: Infinity }))
    rejects(() => posix['reminders.set']({ ...set, wall: '2026-02-30T09:00' }))
    rejects(() => posix['reminders.set']({ ...set, note: 'x'.repeat(1001) }))
    for (const expected of [null, { at: 4 }, { at: 4, wall: '2026-06-10T08:00', note: 'x' }]) {
      expect(posix['reminders.set']({ ...set, expected })).toEqual({ ...set, expected })
    }
    for (const expected of [5, {}, { at: '4' }, { at: 4, note: 1 }, { at: 4, wall: 'noon' }]) {
      rejects(() => posix['reminders.set']({ ...set, expected }))
    }
    rejects(() => posix['reminders.cancel']({}))
    rejects(() => posix['reminders.complete']({ sessionId: 's1', id: 'r1', how: 'seen' }))
    rejects(() => posix['reminders.undo']({ sessionId: 's1', id: 'r1' }))
  })

  it('validates all agentInbox.* RPC params', () => {
    // agentInbox.list
    expect(posix['agentInbox.list'](undefined)).toEqual({})
    expect(posix['agentInbox.list']({})).toEqual({})
    expect(posix['agentInbox.list']({ status: 'open', limit: 25, extra: 1 })).toEqual({
      status: 'open',
      limit: 25,
    })
    expect(posix['agentInbox.list']({ status: 'done' })).toEqual({ status: 'done' })
    expect(posix['agentInbox.list']({ status: 'all', limit: 500 })).toEqual({
      status: 'all',
      limit: 500,
    })
    rejects(() => posix['agentInbox.list']({ status: 'archived' }))
    rejects(() => posix['agentInbox.list']({ limit: 0 }))
    rejects(() => posix['agentInbox.list']({ limit: 501 }))
    rejects(() => posix['agentInbox.list']({ limit: 1.5 }))
    expect(posix['agentInbox.list']({ page: 200, cursor: 'open:5:ibx-1' })).toEqual({
      page: 200,
      cursor: 'open:5:ibx-1',
    })
    expect(posix['agentInbox.list']({ status: 'all', finished: true })).toEqual({
      status: 'all',
      finished: true,
    })
    rejects(() => posix['agentInbox.list']({ finished: false }))
    rejects(() => posix['agentInbox.list']({ finished: 'yes' }))
    rejects(() => posix['agentInbox.list']({ page: 0 }))
    rejects(() => posix['agentInbox.list']({ page: 501 }))
    rejects(() => posix['agentInbox.list']({ page: '200' }))
    rejects(() => posix['agentInbox.list']({ cursor: 'open:5:ibx-1' }))
    rejects(() => posix['agentInbox.list']({ page: 200, cursor: 'x'.repeat(201) }))

    // agentInbox.answer
    expect(posix['agentInbox.answer']({ id: 'ibx-1', answer: 'approve' })).toEqual({
      id: 'ibx-1',
      answer: 'approve',
    })
    expect(
      posix['agentInbox.answer']({
        id: 'ibx-1',
        answer: { option: 'opt-b', text: '  use B  ' },
        label: 'Switched to B',
      }),
    ).toEqual({
      id: 'ibx-1',
      answer: { option: 'opt-b', text: 'use B' },
      label: 'Switched to B',
    })
    // Replies over the 160-char label cap (up to 4,000 chars) are valid when label is omitted or bounded (#12952).
    const reply161 = 'a'.repeat(161)
    const reply4000 = 'b'.repeat(4_000)
    expect(posix['agentInbox.answer']({ id: 'ibx-1', answer: { text: reply161 } })).toEqual({
      id: 'ibx-1',
      answer: { text: reply161 },
    })
    expect(posix['agentInbox.answer']({ id: 'ibx-1', answer: { text: reply4000 } })).toEqual({
      id: 'ibx-1',
      answer: { text: reply4000 },
    })
    rejects(() =>
      posix['agentInbox.answer']({ id: 'ibx-1', answer: { text: reply161 }, label: reply161 }),
    )
    rejects(() => posix['agentInbox.answer']({ id: 'ibx-1', answer: { text: 'c'.repeat(4_001) } }))
    rejects(() => posix['agentInbox.answer']({ id: '', answer: 'approve' }))
    rejects(() => posix['agentInbox.answer']({ id: 'ibx-1', answer: {} }))
    rejects(() => posix['agentInbox.answer']({ id: 'ibx-1', answer: { text: '   ' } }))
    rejects(() => posix['agentInbox.answer']({ id: 'ibx-1', answer: 'bogus' }))

    // agentInbox.markRead
    expect(posix['agentInbox.markRead']({ id: 'ibx-1' })).toEqual({ id: 'ibx-1' })
    expect(posix['agentInbox.markRead']({ id: 'ibx-1', unread: true })).toEqual({
      id: 'ibx-1',
      unread: true,
    })
    rejects(() => posix['agentInbox.markRead']({ id: 'ibx-1', unread: 'yes' }))
    rejects(() => posix['agentInbox.markRead']({}))

    // agentInbox.markAllRead
    expect(posix['agentInbox.markAllRead']({})).toEqual({})
    expect(posix['agentInbox.markAllRead'](undefined)).toEqual({})
    rejects(() => posix['agentInbox.markAllRead']('bad'))

    // agentInbox.later
    expect(posix['agentInbox.later']({ id: 'ibx-1' })).toEqual({ id: 'ibx-1' })
    expect(posix['agentInbox.later']({ id: 'ibx-1', until: 1_800_000_000_000 })).toEqual({
      id: 'ibx-1',
      until: 1_800_000_000_000,
    })
    rejects(() => posix['agentInbox.later']({ id: 'ibx-1', until: 0 }))
    rejects(() => posix['agentInbox.later']({ id: 'ibx-1', until: -10 }))
    rejects(() => posix['agentInbox.later']({ id: 'ibx-1', until: Number.NaN }))

    // agentInbox.reopen & agentInbox.archive
    expect(posix['agentInbox.reopen']({ id: 'ibx-1' })).toEqual({ id: 'ibx-1' })
    expect(posix['agentInbox.archive']({ id: 'ibx-1' })).toEqual({ id: 'ibx-1' })
    rejects(() => posix['agentInbox.reopen']({}))
    rejects(() => posix['agentInbox.archive']({ id: '' }))

    // agentInbox.archiveReports
    expect(posix['agentInbox.archiveReports'](undefined)).toEqual({})
    expect(posix['agentInbox.archiveReports']({})).toEqual({})
    expect(posix['agentInbox.archiveReports']({ autoGeneratedOnly: true })).toEqual({
      autoGeneratedOnly: true,
    })
    expect(posix['agentInbox.archiveReports']({ autoGeneratedOnly: false })).toEqual({
      autoGeneratedOnly: false,
    })
    rejects(() => posix['agentInbox.archiveReports']('bad'))
    rejects(() => posix['agentInbox.archiveReports']({ autoGeneratedOnly: 'yes' }))

    // agentInbox.mute, agentInbox.removeSender, agentInbox.restoreSender
    expect(
      posix['agentInbox.mute']({ sender: { kind: 'session', id: 's1' }, muted: true }),
    ).toEqual({ sender: { kind: 'session', id: 's1' }, muted: true })
    expect(
      posix['agentInbox.mute']({ sender: { kind: 'routine', id: 'r1' }, muted: false }),
    ).toEqual({ sender: { kind: 'routine', id: 'r1' }, muted: false })
    rejects(() => posix['agentInbox.mute']({ sender: { kind: 'bad', id: 's1' }, muted: true }))
    rejects(() => posix['agentInbox.mute']({ sender: { kind: 'session', id: '' }, muted: true }))
    rejects(() => posix['agentInbox.mute']({ sender: { kind: 'session', id: 's1' }, muted: 'yes' }))

    expect(posix['agentInbox.removeSender']({ sender: { kind: 'bot', id: 'b1' } })).toEqual({
      sender: { kind: 'bot', id: 'b1' },
    })
    expect(posix['agentInbox.restoreSender']({ sender: { kind: 'task', id: 't1' } })).toEqual({
      sender: { kind: 'task', id: 't1' },
    })
    rejects(() => posix['agentInbox.removeSender']({ sender: { kind: 'unknown', id: 'x' } }))
    rejects(() => posix['agentInbox.restoreSender']({}))
  })

  it('validates lazy archived session RPCs and excludeArchived on sessions.list', () => {
    expect(posix['sessions.list'](undefined)).toEqual({})
    expect(posix['sessions.list']({ excludeArchived: true })).toEqual({ excludeArchived: true })
    expect(posix['sessions.list']({ projectPath: '/work/repo', excludeArchived: false })).toEqual({
      projectPath: '/work/repo',
      excludeArchived: false,
    })
    rejects(() => posix['sessions.list']({ excludeArchived: 'yes' }))

    expect(posix['sessions.listArchived'](undefined)).toEqual({})
    expect(
      posix['sessions.listArchived']({
        cursor: '1700000000000:sess-1',
        limit: 50,
        projectPath: '/work/repo',
        agentId: 'codex',
        query: 'deploy fix',
        includeDescendants: true,
      }),
    ).toEqual({
      cursor: '1700000000000:sess-1',
      limit: 50,
      projectPath: '/work/repo',
      agentId: 'codex',
      query: 'deploy fix',
      includeDescendants: true,
    })
    expect(posix['sessions.listArchived']({ projectPath: null, limit: 200 })).toEqual({
      projectPath: null,
      limit: 200,
    })
    expect(windows['sessions.listArchived']({ projectPath: 'C:\\Work\\App' })).toEqual({
      projectPath: 'C:\\Work\\App',
    })
    rejects(() => posix['sessions.listArchived']({ cursor: 'not-a-cursor' }))
    rejects(() => posix['sessions.listArchived']({ cursor: '123:' }))
    rejects(() => posix['sessions.listArchived']({ cursor: ':sess-1' }))
    rejects(() => posix['sessions.listArchived']({ cursor: '-5:sess-1' }))
    rejects(() => posix['sessions.listArchived']({ cursor: '123:bad\0id' }))
    rejects(() => posix['sessions.listArchived']({ limit: 0 }))
    rejects(() => posix['sessions.listArchived']({ limit: 201 }))
    rejects(() => posix['sessions.listArchived']({ limit: 1.5 }))
    rejects(() => posix['sessions.listArchived']({ projectPath: 'relative/path' }))
    rejects(() => windows['sessions.listArchived']({ projectPath: '/posix/path' }))
    rejects(() => posix['sessions.listArchived']({ agentId: 'unknown-agent' }))
    rejects(() => posix['sessions.listArchived']({ query: 'a'.repeat(201) }))
    rejects(() => posix['sessions.listArchived']({ query: 'bad\0query' }))
    rejects(() => posix['sessions.listArchived']({ includeDescendants: 'true' }))

    expect(posix['sessions.archivedStats'](undefined)).toBeUndefined()
    expect(posix['sessions.archivedStats']({})).toBeUndefined()
    rejects(() => posix['sessions.archivedStats']({ projectPath: '/work/repo' }))

    expect(posix['sessions.summary']({ sessionId: 'sess-1' })).toEqual({ sessionId: 'sess-1' })
    expect(posix['sessions.summary']({ sessionId: 'sess-1', includeFamily: true })).toEqual({
      sessionId: 'sess-1',
      includeFamily: true,
    })
    rejects(() => posix['sessions.summary']({}))
    rejects(() => posix['sessions.summary']({ sessionId: '' }))
    rejects(() => posix['sessions.summary']({ sessionId: 'sess-1', includeFamily: 1 }))
  })

  it('validates sessions.show optional focused boolean', () => {
    expect(posix['sessions.show']({ sessionIds: ['sess-1'] })).toEqual({
      sessionIds: ['sess-1'],
    })
    expect(posix['sessions.show']({ sessionIds: ['sess-1'], focused: true })).toEqual({
      sessionIds: ['sess-1'],
      focused: true,
    })
    expect(posix['sessions.show']({ sessionIds: ['sess-1'], focused: false })).toEqual({
      sessionIds: ['sess-1'],
      focused: false,
    })
    for (const bad of ['false', 0, null, {}]) {
      rejects(() => posix['sessions.show']({ sessionIds: ['sess-1'], focused: bad }))
      rejects(() => posix['sessions.show']({ sessionIds: ['sess-1'], reminders: bad }))
    }
    expect(posix['sessions.show']({ sessionIds: ['sess-1'], reminders: true })).toEqual({
      sessionIds: ['sess-1'],
      reminders: true,
    })
  })

  it('validates sessions.archiveCompletedSubsessions', () => {
    const fn = posix['sessions.archiveCompletedSubsessions']
    expect(fn({ sessionId: 'parent-1', extra: 1 })).toEqual({ sessionId: 'parent-1' })
    expect(
      fn({
        sessionId: 'parent-1',
        includeFailed: false,
        excludeIds: [' child-1 ', 'child-2'],
      }),
    ).toEqual({
      sessionId: 'parent-1',
      includeFailed: false,
      excludeIds: ['child-1', 'child-2'],
    })
    rejects(() => fn({}))
    rejects(() => fn({ sessionId: '' }))
    rejects(() => fn({ sessionId: 'parent-1', includeFailed: 'false' }))
    rejects(() => fn({ sessionId: 'parent-1', excludeIds: 'child-1' }))
    rejects(() => fn({ sessionId: 'parent-1', excludeIds: [''] }))
    rejects(() => fn({ sessionId: 'parent-1', excludeIds: ['   '] }))
    rejects(() => fn({ sessionId: 'parent-1', excludeIds: [123] }))
    rejects(() =>
      fn({
        sessionId: 'parent-1',
        excludeIds: Array.from({ length: 51 }, (_, i) => `c-${i}`),
      }),
    )
  })

  it('validates sessions.dismissNotice', () => {
    const fn = posix['sessions.dismissNotice']
    expect(fn({ sessionId: 'sess-1', entryId: 'e:42', extra: true })).toEqual({
      sessionId: 'sess-1',
      entryId: 'e:42',
    })
    rejects(() => fn({}))
    rejects(() => fn({ sessionId: 'sess-1' }))
    rejects(() => fn({ entryId: 'e:42' }))
    rejects(() => fn({ sessionId: '', entryId: 'e:42' }))
    rejects(() => fn({ sessionId: 'sess-1', entryId: '' }))
    rejects(() => fn({ sessionId: 'sess-1', entryId: 42 }))
    rejects(() => fn({ sessionId: 'sess-1', entryId: 'x'.repeat(1_025) }))
  })

  it('validates role parameters on sessions.switchAgent and sessions.retry', () => {
    const sw = posix['sessions.switchAgent']
    const base = {
      sessionId: 'sess-1',
      agentId: 'claude-code',
      content: [{ type: 'text', text: 'hello' }],
    }
    expect(sw(base)).toMatchObject({ sessionId: 'sess-1', agentId: 'claude-code' })
    expect(sw({ ...base, role: 'code-reviewer' })).toMatchObject({ role: 'code-reviewer' })
    expect(sw({ ...base, role: null })).toMatchObject({ role: null })
    rejects(() => sw({ ...base, role: '' }))
    rejects(() => sw({ ...base, role: 123 }))

    const retry = posix['sessions.retry']
    expect(
      retry({
        sessionId: 'sess-1',
        switchAgent: { agentId: 'codex', role: 'architect' },
      }),
    ).toMatchObject({ switchAgent: { agentId: 'codex', role: 'architect' } })
    expect(
      retry({
        sessionId: 'sess-1',
        switchAgent: { agentId: 'codex', role: null },
      }),
    ).toMatchObject({ switchAgent: { agentId: 'codex', role: null } })
    rejects(() => retry({ sessionId: 'sess-1', switchAgent: { agentId: 'codex', role: '' } }))
  })

  it('validates roles.listEditable, roles.save, and roles.delete', () => {
    expect(posix['roles.listEditable'](undefined)).toBeUndefined()
    expect(posix['roles.listEditable']({})).toBeUndefined()
    rejects(() => posix['roles.listEditable']({ extra: true }))

    const save = posix['roles.save']
    expect(
      save({
        slug: 'code-reviewer',
        previousSlug: 'old-reviewer',
        title: 'Code Reviewer',
        description: 'Strict review',
        suggests: { agent: 'claude-code', model: 'opus', effort: 'high' },
        needs: { skills: ['review'], mcp: ['github'] },
        body: 'Check edge cases.',
      }),
    ).toEqual({
      slug: 'code-reviewer',
      previousSlug: 'old-reviewer',
      title: 'Code Reviewer',
      description: 'Strict review',
      suggests: { agent: 'claude-code', model: 'opus', effort: 'high' },
      needs: { skills: ['review'], mcp: ['github'] },
      body: 'Check edge cases.',
    })
    rejects(() => save({ slug: '../evil', title: 'Bad', body: 'Hi' }))
    rejects(() => save({ slug: 'a..b', title: 'Bad', body: 'Hi' }))
    rejects(() => save({ slug: 'ok', title: 'Bad', body: '   ' }))
    rejects(() => save({ slug: 'ok', previousSlug: '../x', title: 'Bad', body: 'Hi' }))

    // #7133: align title/description/suggestion max lengths with single source of truth (code points)
    expect(save({ slug: 'ok', title: 'a'.repeat(100), body: 'Hi' }).title).toBe('a'.repeat(100))
    expect(save({ slug: 'ok', title: `${'a'.repeat(99)}😀`, body: 'Hi' }).title).toBe(
      `${'a'.repeat(99)}😀`,
    )
    expect(
      save({ slug: 'ok', previousSlug: 'ok', title: 'In-place', body: 'Hi' }).previousSlug,
    ).toBe('ok')
    rejects(() => save({ slug: 'ok', title: 'a'.repeat(101), body: 'Hi' }))
    rejects(() => save({ slug: 'ok', title: 'a'.repeat(120), body: 'Hi' }))
    rejects(() => save({ slug: 'ok', title: `${'a'.repeat(100)}😀`, body: 'Hi' }))
    rejects(() => save({ slug: 'ok', title: 'Ok', description: 'd'.repeat(501), body: 'Hi' }))
    rejects(() =>
      save({ slug: 'ok', title: 'Ok', suggests: { model: 'm'.repeat(201) }, body: 'Hi' }),
    )

    const del = posix['roles.delete']
    expect(del({ slug: 'code-reviewer' })).toEqual({ slug: 'code-reviewer' })
    rejects(() => del({ slug: '../evil' }))
    rejects(() => del({ slug: '' }))
    rejects(() => del({}))
  })

  it('validates sessions.pageWindow', () => {
    const win = posix['sessions.pageWindow']
    expect(win({ sessionId: 'sess-1', before: 80000, from: 0 })).toEqual({
      sessionId: 'sess-1',
      before: 80000,
      from: 0,
    })
    expect(
      win({ sessionId: 'sess-1', before: 80000, entryId: 'e:1', alignTurn: false, extra: 1 }),
    ).toEqual({
      sessionId: 'sess-1',
      before: 80000,
      entryId: 'e:1',
      alignTurn: false,
    })
    rejects(() => win({ sessionId: 'sess-1', before: 80000 }))
    rejects(() => win({ sessionId: 'sess-1', before: -1, from: 0 }))
    rejects(() => win({ sessionId: 'sess-1', before: 100, from: -1 }))
    rejects(() => win({ sessionId: 'sess-1', before: 100, from: 0, alignTurn: 'yes' }))
  })

  it('validates ssh.revokeLease and rejects empty or ambiguous payloads', () => {
    const revoke = posix['ssh.revokeLease']
    expect(revoke(buildSshRevokeLeaseParams())).toEqual({ all: true })
    expect(revoke({ all: true, extra: 'ignored' })).toEqual({ all: true })
    expect(revoke(buildSshRevokeLeaseParams({ id: 'lease-1' }))).toEqual({ leaseId: 'lease-1' })
    expect(revoke({ leaseId: 'lease-1', all: false })).toEqual({ leaseId: 'lease-1', all: false })

    rejects(() => revoke({}))
    rejects(() => revoke({ all: false }))
    rejects(() => revoke({ leaseId: '' }))
    rejects(() => revoke({ leaseId: '   ' }))
    rejects(() => revoke({ leaseId: 123 }))
    rejects(() => revoke({ leaseId: 'x'.repeat(1_025) }))
    rejects(() => revoke({ all: 'true' }))
    rejects(() => revoke({ all: 1 }))
    rejects(() => revoke({ all: null }))
    rejects(() => revoke({ all: true, leaseId: 'lease-1' }))
    rejects(() => revoke(undefined))
    rejects(() => revoke(null))
  })

  it('takes answers to an SSH server only as short single lines, and never repeats one', () => {
    const answer = posix['ssh.answerSignIn']
    const base = { askId: 'ask-1', round: 1 }
    expect(answer({ ...base, answers: ['123456', ''] })).toEqual({
      ...base,
      answers: ['123456', ''],
    })
    expect(answer({ ...base, answers: null })).toEqual({ ...base, answers: null })
    for (const answers of [
      undefined,
      'canary',
      [],
      ['canary\n'],
      [`canary${'x'.repeat(2000)}`],
      Array(11).fill('canary'),
      [{ canary: 1 }],
    ]) {
      expect(() => answer({ ...base, answers })).toThrow(/^(?!.*canary)/)
    }
    rejects(() => answer({ ...base, round: 0, answers: ['1'] }))
    rejects(() => posix['ssh.claimSignIn']({}))
    rejects(() => posix['ssh.probeServers']({ serverIds: ['a'], signIn: 'yes' }))
    expect(posix['ssh.probeServers']({ serverIds: ['a'], signIn: true })).toEqual({
      serverIds: ['a'],
      signIn: true,
    })
  })

  it('validates ssh.probeDraft logins, addresses, trusted keys and secret sizes', () => {
    const probe = posix['ssh.probeDraft']
    const base = {
      requestId: 'req-1',
      host: 'example.com',
      port: 22,
      username: 'deploy',
      login: { kind: 'typed', authType: 'managed_password', password: 'secret' },
    }
    const fingerprint = `SHA256:${'A'.repeat(43)}`
    expect(probe({ ...base, trustedKey: { algorithm: 'ssh-ed25519', fingerprint } })).toEqual({
      ...base,
      trustedKey: { algorithm: 'ssh-ed25519', fingerprint },
    })
    expect(probe({ ...base, login: { kind: 'saved', credentialId: 'cred-1', extra: 1 } })).toEqual({
      ...base,
      login: { kind: 'saved', credentialId: 'cred-1' },
    })
    expect(
      probe({
        ...base,
        login: { kind: 'typed', authType: 'ssh_agent', agentProvider: '1password' },
      }).login,
    ).toEqual({ kind: 'typed', authType: 'ssh_agent', agentProvider: '1password' })

    expect(probe({ ...base, host: '::1' }).host).toBe('::1')
    expect(probe({ ...base, host: 'fe80::1%en0' }).host).toBe('fe80::1%en0')
    expect(probe({ ...base, host: 'exa_mple.invalid' }).host).toBe('exa_mple.invalid')

    rejects(() => probe({ ...base, host: '-oProxyCommand=x' }))
    rejects(() => probe({ ...base, host: 'ssh://example.invalid' }))
    rejects(() => probe({ ...base, host: 'example.invalid:22:33' }))
    rejects(() => probe({ ...base, host: 'a b' }))
    rejects(() => probe({ ...base, host: 'fe80::1%en0 -oProxyCommand=x' }))
    rejects(() => probe({ ...base, username: '-x' }))
    rejects(() => probe({ ...base, port: 0 }))
    rejects(() => probe({ ...base, port: 99999 }))
    rejects(() => probe({ ...base, port: '22' }))
    rejects(() => probe({ ...base, requestId: 'r'.repeat(129) }))
    rejects(() => probe({ ...base, login: { kind: 'other' } }))
    rejects(() => probe({ ...base, login: { kind: 'typed', authType: 'nope' } }))
    rejects(() =>
      probe({
        ...base,
        login: { kind: 'typed', authType: 'managed_password', password: 'p'.repeat(4097) },
      }),
    )
    rejects(() =>
      probe({
        ...base,
        login: { kind: 'typed', authType: 'managed_key', privateKey: 'k'.repeat(64 * 1024 + 1) },
      }),
    )
    rejects(() =>
      probe({
        ...base,
        login: { kind: 'typed', authType: 'ssh_agent', agentProvider: 'gpg' },
      }),
    )
    rejects(() =>
      probe({ ...base, trustedKey: { algorithm: 'ssh-ed25519', fingerprint: 'MD5:x' } }),
    )
    rejects(() => probe({ ...base, trustedKey: { algorithm: 'a b', fingerprint } }))

    expect(posix['ssh.cancelDraftProbe']({ requestId: 'req-1' })).toEqual({ requestId: 'req-1' })
    rejects(() => posix['ssh.cancelDraftProbe']({ requestId: '' }))
    expect(posix['ssh.listAgentKeys']({ agentProvider: 'system' })).toEqual({
      agentProvider: 'system',
    })
    rejects(() => posix['ssh.listAgentKeys']({ agentProvider: 'system', agentSocketPath: 'a\0b' }))
  })

  it('validates git.discardChanges for legacy paths and typed change entries (#7530)', () => {
    const discard = posix['git.discardChanges']
    expect(discard({ projectPath: '/repo', paths: ['a'] })).toEqual({
      projectPath: '/repo',
      paths: ['a'],
    })
    expect(
      discard({
        projectPath: '/repo',
        entries: [{ path: 'a', status: 'deleted' }],
      }),
    ).toEqual({
      projectPath: '/repo',
      entries: [{ path: 'a', status: 'deleted' }],
    })
    expect(
      discard({
        projectPath: '/repo',
        entries: [
          { path: 'a', status: 'deleted' },
          { path: 'a', status: 'untracked' },
        ],
      }),
    ).toEqual({
      projectPath: '/repo',
      entries: [
        { path: 'a', status: 'deleted' },
        { path: 'a', status: 'untracked' },
      ],
    })
    expect(
      discard({
        projectPath: '/repo',
        paths: ['a'],
        entries: [{ path: 'a', status: 'deleted' }],
      }),
    ).toEqual({
      projectPath: '/repo',
      paths: ['a'],
      entries: [{ path: 'a', status: 'deleted' }],
    })

    rejects(() => discard({ projectPath: '/repo' }))
    rejects(() => discard({ projectPath: '/repo', entries: [] }))
    rejects(() => discard({ projectPath: '/repo', entries: [{ path: 'a', status: 'bogus' }] }))
    rejects(() => discard({ projectPath: '/repo', entries: [{ path: '../a', status: 'deleted' }] }))
    rejects(() =>
      discard({
        projectPath: '/repo',
        entries: [
          { path: 'a', status: 'deleted' },
          { path: 'a', status: 'deleted' },
        ],
      }),
    )
    rejects(() =>
      discard({
        projectPath: '/repo',
        paths: ['b'],
        entries: [{ path: 'a', status: 'deleted' }],
      }),
    )
  })

  it('validates git.revertDiffChange and git.undoRevertDiffChange (#11096)', () => {
    const revert = posix['git.revertDiffChange']
    const undo = posix['git.undoRevertDiffChange']
    const shaA = 'a'.repeat(64)
    const shaB = 'b'.repeat(64)
    const shaC = 'c'.repeat(64)
    const token = 'f'.repeat(32)
    const validChange = {
      oldStart: 2,
      oldCount: 1,
      newStart: 2,
      newCount: 2,
      contentHash: shaC,
    }

    expect(
      revert({
        projectPath: '/repo',
        path: 'src/a.ts',
        oldPath: null,
        oldVersion: shaA,
        newVersion: shaB,
        change: { ...validChange, ignoredExtra: 123 },
      }),
    ).toEqual({
      projectPath: '/repo',
      path: 'src/a.ts',
      oldPath: null,
      oldVersion: shaA,
      newVersion: shaB,
      change: validChange,
    })

    expect(
      revert({
        projectPath: '/repo',
        path: 'src/new.ts',
        oldPath: 'src/old.ts',
        oldVersion: shaA,
        newVersion: shaB,
        change: validChange,
      }),
    ).toMatchObject({ oldPath: 'src/old.ts' })

    rejects(() =>
      revert({
        projectPath: '/repo',
        path: '../escape.ts',
        oldPath: null,
        oldVersion: shaA,
        newVersion: shaB,
        change: validChange,
      }),
    )
    rejects(() =>
      revert({
        projectPath: '/repo',
        path: 'src/a.ts',
        oldPath: null,
        oldVersion: 'not-a-sha',
        newVersion: shaB,
        change: validChange,
      }),
    )
    rejects(() =>
      revert({
        projectPath: '/repo',
        path: 'src/a.ts',
        oldPath: null,
        oldVersion: shaA,
        newVersion: shaB,
        change: { ...validChange, oldCount: 0, newCount: 0 },
      }),
    )

    expect(
      undo({
        projectPath: '/repo',
        path: 'src/a.ts',
        oldPath: null,
        oldVersion: shaA,
        currentVersion: shaB,
        undoToken: token,
      }),
    ).toEqual({
      projectPath: '/repo',
      path: 'src/a.ts',
      oldPath: null,
      oldVersion: shaA,
      currentVersion: shaB,
      undoToken: token,
    })

    rejects(() =>
      undo({
        projectPath: '/repo',
        path: 'src/a.ts',
        oldPath: null,
        oldVersion: shaA,
        currentVersion: shaB,
        undoToken: 'short',
      }),
    )
    rejects(() =>
      undo({
        projectPath: '/repo',
        path: 'src/a.ts',
        oldPath: null,
        oldVersion: shaA,
        currentVersion: 'BAD',
        undoToken: token,
      }),
    )
  })

  it('validates sessions.toolSwitchAgent parameters and botUserSession invariants (#7573)', () => {
    const sw = posix['sessions.toolSwitchAgent']
    expect(
      sw({
        sessionId: 'sess-1',
        agentId: 'codex',
        options: { model: 'gpt-5', fast_mode: true },
        mode: 'workspace-write',
        maxRank: 2,
        summarize: true,
        text: 'Continue task',
        from: { sessionId: 'parent-1', title: 'Parent', report: false },
        extra: 1,
      }),
    ).toEqual({
      sessionId: 'sess-1',
      agentId: 'codex',
      options: { model: 'gpt-5', fast_mode: true },
      mode: 'workspace-write',
      maxRank: 2,
      summarize: true,
      text: 'Continue task',
      from: { sessionId: 'parent-1', title: 'Parent', report: false },
    })

    expect(
      sw({
        sessionId: 'sess-1',
        agentId: 'claude-code',
        botUserSession: true,
        from: {
          sessionId: 'bot-main',
          title: 'Bot',
          bot: { id: 'bot-1', name: 'Helper', level: 'write' },
        },
      }),
    ).toMatchObject({
      sessionId: 'sess-1',
      agentId: 'claude-code',
      botUserSession: true,
    })

    rejects(() => sw({ sessionId: 'sess-1', agentId: 'unknown-agent' }))
    rejects(() => sw({ sessionId: 'sess-1', agentId: 'codex', maxRank: 5 }))
    rejects(() => sw({ sessionId: 'sess-1', agentId: 'codex', maxRank: 0 }))
    rejects(() => sw({ sessionId: 'sess-1', agentId: 'codex', summarize: 'yes' }))
    rejects(() => sw({ sessionId: 'sess-1', agentId: 'codex', botUserSession: true }))
    rejects(() =>
      sw({
        sessionId: 'sess-1',
        agentId: 'codex',
        botUserSession: true,
        from: { sessionId: 'user-1', title: 'User' },
      }),
    )
  })

  it('validates sessions.create authorizedRoots and rejects empty, relative, scratch, or traversal paths (#8109)', () => {
    const create = posix['sessions.create']
    expect(
      create({
        agentId: 'codex',
        projectPath: '/srv/app/packages/core',
        authorizedRoots: ['/srv/app', '/srv/app', '/srv/shared'],
      }),
    ).toEqual({
      agentId: 'codex',
      projectPath: '/srv/app/packages/core',
      authorizedRoots: ['/srv/app', '/srv/shared'],
    })

    // Empty array, non-array, scratch projectPath, relative root, NUL, and `..` traversal fail closed.
    rejects(() =>
      create({
        agentId: 'codex',
        projectPath: '/srv/app/sub',
        authorizedRoots: [],
      }),
    )
    rejects(() =>
      create({
        agentId: 'codex',
        projectPath: '/srv/app/sub',
        authorizedRoots: '/srv/app',
      }),
    )
    rejects(() =>
      create({
        agentId: 'codex',
        projectPath: null,
        authorizedRoots: ['/srv/app'],
      }),
    )
    rejects(() =>
      create({
        agentId: 'codex',
        projectPath: '/srv/app/sub',
        authorizedRoots: ['relative/app'],
      }),
    )
    rejects(() =>
      create({
        agentId: 'codex',
        projectPath: '/srv/app/sub',
        authorizedRoots: ['/srv/app/\0bad'],
      }),
    )
    rejects(() =>
      create({
        agentId: 'codex',
        projectPath: '/srv/app/sub',
        authorizedRoots: ['/srv/app/../outside'],
      }),
    )
    rejects(() =>
      create({
        agentId: 'codex',
        projectPath: '/srv/app/escape/../outside',
        authorizedRoots: ['/srv/app'],
      }),
    )
    rejects(() =>
      create({
        agentId: 'codex',
        projectPath: '/srv/app/sub',
        authorizedRoots: Array.from({ length: 33 }, (_, i) => `/srv/root-${i}`),
      }),
    )
  })

  it('preserves trailing Unicode and ASCII whitespace in fs.* paths while rejecting blank or non-absolute paths (#7218)', () => {
    const fullwidthPosix = '/tmp/demo.txt\u3000'
    const nbspPosix = '/tmp/demo.txt\u00a0'
    const asciiSpacePosix = '/tmp/demo.txt '
    const fullwidthWin = 'C:\\temp\\demo.txt\u3000'
    const nbspWin = 'C:\\temp\\demo.txt\u00a0'

    expect(posix['fs.listDir']({ path: '/tmp/dir\u3000' })).toEqual({ path: '/tmp/dir\u3000' })
    expect(posix['fs.stat']({ path: fullwidthPosix })).toEqual({ path: fullwidthPosix })
    expect(posix['fs.read']({ path: fullwidthPosix })).toEqual({ path: fullwidthPosix })
    expect(posix['fs.write']({ path: nbspPosix, text: 'ok', version: null })).toEqual({
      path: nbspPosix,
      text: 'ok',
      version: null,
    })
    expect(posix['fs.mkdir']({ path: '/tmp/dir\u00a0' })).toEqual({ path: '/tmp/dir\u00a0' })
    expect(posix['fs.rename']({ from: fullwidthPosix, to: '/tmp/fresh.txt' })).toEqual({
      from: fullwidthPosix,
      to: '/tmp/fresh.txt',
    })
    expect(posix['fs.rename']({ from: asciiSpacePosix, to: '/tmp/fresh.txt' })).toEqual({
      from: asciiSpacePosix,
      to: '/tmp/fresh.txt',
    })
    expect(posix['fs.delete']({ paths: [fullwidthPosix, nbspPosix] })).toEqual({
      paths: [fullwidthPosix, nbspPosix],
    })
    expect(posix['fs.read']({ path: '~/demo.txt\u3000' })).toEqual({ path: '~/demo.txt\u3000' })

    expect(windows['fs.rename']({ from: fullwidthWin, to: 'C:\\temp\\fresh.txt' })).toEqual({
      from: fullwidthWin,
      to: 'C:\\temp\\fresh.txt',
    })
    expect(windows['fs.delete']({ paths: [fullwidthWin, nbspWin] })).toEqual({
      paths: [fullwidthWin, nbspWin],
    })

    // Empty, whitespace-only, leading-space non-absolute, and NUL paths are still rejected.
    rejects(() => posix['fs.read']({ path: '' }))
    rejects(() => posix['fs.read']({ path: '   ' }))
    rejects(() => posix['fs.read']({ path: '\u3000' }))
    rejects(() => posix['fs.read']({ path: ' /tmp/demo.txt' }))
    rejects(() => posix['fs.delete']({ paths: ['\u3000'] }))
    rejects(() => windows['fs.rename']({ from: ' C:\\temp\\demo.txt', to: 'C:\\temp\\a.txt' }))
    rejects(() => posix['fs.stat']({ path: '/tmp/bad\0path' }))
  })

  it('validates avatarPacks.readAvatar and cross-host bots.applyPackAvatar bundles (#8209)', () => {
    const safeSvgB64 = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="36" fill="currentColor"/></svg>',
    ).toString('base64')
    const spriteSvgB64 = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="20" y="20" width="60" height="60" fill="currentColor"/></svg>',
    ).toString('base64')

    expect(
      posix['avatarPacks.readAvatar']({ packId: 'micah', avatarId: 'bot_1', extra: 1 }),
    ).toEqual({
      packId: 'micah',
      avatarId: 'bot_1',
    })
    rejects(() => posix['avatarPacks.readAvatar']({ packId: '../etc', avatarId: 'a' }))
    rejects(() => posix['avatarPacks.readAvatar']({ packId: 'Micah', avatarId: 'a' }))
    rejects(() => posix['avatarPacks.readAvatar']({ packId: 'micah', avatarId: '../a' }))

    expect(
      posix['bots.applyPackAvatar']({
        botId: 'bot-abc123',
        packId: 'micah',
        avatarId: 'hero',
        palette: 'indigo',
        extra: true,
      }),
    ).toEqual({
      botId: 'bot-abc123',
      packId: 'micah',
      avatarId: 'hero',
      palette: 'indigo',
    })

    const rig = {
      v: 1 as const,
      box: [0, 0, 128, 128] as [number, number, number, number],
      body: {
        o: [64, 64] as [number, number],
        shapes: [{ k: 'sprite' as const, asset: 'assets/body.svg', x: 0, y: 0, w: 128, h: 128 }],
      },
    }
    expect(
      posix['bots.applyPackAvatar']({
        botId: 'bot-abc123',
        packId: 'micah',
        avatarId: 'hero',
        bundle: {
          mode: 'fullBleed',
          extraField: 'drop',
          files: {
            idle: { mime: 'image/svg+xml', dataBase64: safeSvgB64, junk: 1 },
          },
          rig,
          rigAssetFiles: {
            'assets/body.svg': { mime: 'image/svg+xml', dataBase64: spriteSvgB64 },
          },
        },
      }),
    ).toEqual({
      botId: 'bot-abc123',
      packId: 'micah',
      avatarId: 'hero',
      bundle: {
        mode: 'fullBleed',
        files: {
          idle: { mime: 'image/svg+xml', dataBase64: safeSvgB64 },
        },
        rig,
        rigAssetFiles: {
          'assets/body.svg': { mime: 'image/svg+xml', dataBase64: spriteSvgB64 },
        },
      },
    })

    rejects(() =>
      posix['bots.applyPackAvatar']({ botId: 'bot-abc123', packId: '../micah', avatarId: 'hero' }),
    )
    rejects(() =>
      posix['bots.applyPackAvatar']({
        botId: 'bot-abc123',
        packId: 'micah',
        avatarId: 'hero',
        palette: 'ultraviolet',
      }),
    )
    rejects(() =>
      posix['bots.applyPackAvatar']({
        botId: 'bot-abc123',
        packId: 'micah',
        avatarId: 'hero',
        bundle: {
          mode: 'fullBleed',
          files: {
            idle: {
              mime: 'image/svg+xml',
              dataBase64: Buffer.from('<svg><script>alert(1)</script></svg>').toString('base64'),
            },
          },
        },
      }),
    )
    rejects(() =>
      posix['bots.applyPackAvatar']({
        botId: 'bot-abc123',
        packId: 'micah',
        avatarId: 'hero',
        bundle: {
          mode: 'fullBleed',
          files: { idle: { mime: 'image/svg+xml', dataBase64: safeSvgB64 } },
          rig,
        },
      }),
    )
  })

  it('validates proxy.status and proxy.test parameters strictly', () => {
    const status = posix['proxy.status']
    const test = posix['proxy.test']
    expect(status(undefined)).toBeUndefined()
    expect(test(undefined)).toEqual({})
    expect(test({})).toEqual({})
    expect(test({ url: 'http://127.0.0.1:7890' })).toEqual({ url: 'http://127.0.0.1:7890' })
    expect(test({ agentId: 'codex', url: 'socks5://127.0.0.1:10808' })).toEqual({
      agentId: 'codex',
      url: 'socks5://127.0.0.1:10808',
    })
    rejects(() => test({ agentId: 'unknown-agent' }))
    rejects(() => test({ url: 123 }))
    rejects(() => test({ url: 'http://127.0.0.1:7890\nHost: evil' }))
    rejects(() => test({ url: 'http://127.0.0.1:7890\0' }))
    rejects(() => test({ url: `http://example.com/${'a'.repeat(2049)}` }))
  })

  it('validates Session Import 2.0 RPCs and upgraded sessions.import options', () => {
    const discover = posix['sessions.discoverImportable']
    expect(discover(undefined)).toEqual({})
    expect(
      discover({
        agentIds: ['claude-code'],
        harnessIds: ['zcode', 'cline', 'cursor'],
        projectPath: '/repo',
        query: 'zcode --resume sid-1',
        includeUnregistered: true,
        includeProtocol: false,
        hideEmpty: true,
        hideImported: false,
        updatedAfter: 1_750_000_000_000,
        limit: 50,
        cursor: '10',
        extra: 'drop',
      }),
    ).toEqual({
      agentIds: ['claude-code'],
      harnessIds: ['zcode', 'cline', 'cursor'],
      projectPath: '/repo',
      query: 'zcode --resume sid-1',
      includeUnregistered: true,
      includeProtocol: false,
      hideEmpty: true,
      hideImported: false,
      updatedAfter: 1_750_000_000_000,
      limit: 50,
      cursor: '10',
    })
    rejects(() => discover({ harnessIds: ['unknown-harness'] }))
    rejects(() => discover({ limit: 0 }))
    rejects(() => discover({ limit: 5000 }))
    rejects(() => discover({ updatedAfter: -5 }))

    const titles = posix['sessions.importableTitles']
    const key = 'codex\0/Users/dev/.codex\0sid-1'
    expect(titles({ dedupeKeys: [key], extra: 1 })).toEqual({ dedupeKeys: [key] })
    rejects(() => titles({}))
    rejects(() => titles({ dedupeKeys: [1] }))
    rejects(() => titles({ dedupeKeys: [''] }))
    rejects(() => titles({ dedupeKeys: Array.from({ length: 9 }, () => key) }))

    const preview = posix['sessions.previewImportable']
    expect(
      preview({
        harnessId: 'zcode',
        agentId: 'zcode',
        configDir: '/Users/dev/.zcode',
        nativeSessionId: 'sid-1',
        cwd: '/repo',
        extra: 1,
      }),
    ).toEqual({
      harnessId: 'zcode',
      agentId: 'zcode',
      configDir: '/Users/dev/.zcode',
      nativeSessionId: 'sid-1',
      cwd: '/repo',
    })
    rejects(() => preview({ harnessId: 'zcode', nativeSessionId: '' }))
    rejects(() => preview({ harnessId: 'nope', nativeSessionId: 'sid-1' }))

    const imp = posix['sessions.import']
    expect(
      imp({
        agentId: 'zcode',
        acpSessionId: 'sid-1',
        overrideCwd: '/repo/wt',
        sourceHarnessId: 'zcode',
        configDir: '/Users/dev/.zcode',
        tier: 'resumable',
        continueWithAgentId: 'claude-code',
        remoteSessionId: 'zcode-sid-1',
        autoAddProject: false,
        replica: {
          title: 'Bundle',
          turns: [{ role: 'user', text: 'hi' }],
        },
      }),
    ).toEqual({
      agentId: 'zcode',
      acpSessionId: 'sid-1',
      overrideCwd: '/repo/wt',
      sourceHarnessId: 'zcode',
      configDir: '/Users/dev/.zcode',
      tier: 'resumable',
      continueWithAgentId: 'claude-code',
      remoteSessionId: 'zcode-sid-1',
      autoAddProject: false,
      replica: {
        title: 'Bundle',
        turns: [{ role: 'user', text: 'hi' }],
      },
    })
    rejects(() => imp({ agentId: 'zcode', acpSessionId: 'sid-1', tier: 'invalid' }))
    rejects(() => imp({ agentId: 'zcode', acpSessionId: 'sid-1', autoAddProject: 'yes' }))
    rejects(() =>
      imp({
        agentId: 'zcode',
        acpSessionId: 'sid-1',
        replica: { turns: [{ role: 'system', text: 'nope' }] },
      }),
    )

    const batch = posix['sessions.importBatch']
    expect(
      batch({
        items: [{ harnessId: 'zcode', acpSessionId: 'sid-1', clientKey: 'k1' }],
        concurrency: 4,
        autoAddProject: true,
      }),
    ).toEqual({
      items: [{ harnessId: 'zcode', acpSessionId: 'sid-1', clientKey: 'k1' }],
      concurrency: 4,
      autoAddProject: true,
    })
    rejects(() => batch({ items: [] }))
    rejects(() => batch({ items: [{ acpSessionId: 'sid-1' }] }))
    rejects(() =>
      batch({ items: [{ harnessId: 'zcode', acpSessionId: 'sid-1' }], concurrency: 99 }),
    )

    const reg = posix['sessions.registerImportConfigDir']
    expect(
      reg({ harnessId: 'claude-code', configDir: '/Users/dev/.claude-work', name: 'Work' }),
    ).toEqual({ harnessId: 'claude-code', configDir: '/Users/dev/.claude-work', name: 'Work' })
    rejects(() => reg({ harnessId: 'unknown', configDir: '/Users/dev/.x' }))
    rejects(() => reg({ harnessId: 'claude-code', configDir: '' }))

    // External tool migration RPCs (#3451)
    expect(posix['migration.detect'](undefined)).toBeUndefined()
    expect(posix['migration.cacheStatus'](undefined)).toBeUndefined()
    expect(posix['migration.clearCache'](undefined)).toBeUndefined()
    expect(posix['migration.scan']({ scanId: 'mig-1', source: 'orca' })).toEqual({
      scanId: 'mig-1',
      source: 'orca',
    })
    expect(
      posix['migration.scan']({ scanId: 'mig-2', source: 't3', sourceDir: '/Users/dev/.t3' }),
    ).toEqual({
      scanId: 'mig-2',
      source: 't3',
      sourceDir: '/Users/dev/.t3',
    })
    rejects(() => posix['migration.scan']({ scanId: 'mig-3', source: 'unknown' }))
    rejects(() =>
      posix['migration.scan']({ scanId: 'mig-4', source: 'paseo', sourceDir: 'relative/dir' }),
    )
    expect(posix['migration.cancelScan']({ scanId: 'mig-1' })).toEqual({ scanId: 'mig-1' })
    expect(
      posix['migration.inspectOffline']({ scanId: 'off-1', targetPath: '/Users/dev/bundle' }),
    ).toEqual({ scanId: 'off-1', targetPath: '/Users/dev/bundle' })
    rejects(() =>
      posix['migration.inspectOffline']({ scanId: 'off-2', targetPath: 'relative/bundle' }),
    )
    const apply = posix['migration.apply']
    expect(
      apply({
        applyId: 'apply-1',
        plan: {
          schemaVersion: 1,
          migratorVersion: '0.1.0',
          generatedAt: '2026-12-21T00:00:00.000Z',
          sources: [],
          projects: [],
          sessions: [],
          bots: [],
          repoInitScripts: [],
          skipped: [],
          warnings: [],
        },
        options: {
          importProjects: true,
          importSessions: true,
          importBots: false,
          importRepoInitScripts: false,
          clearCacheAfter: true,
        },
      }),
    ).toMatchObject({
      applyId: 'apply-1',
      options: {
        importProjects: true,
        importSessions: true,
        importBots: false,
        importRepoInitScripts: false,
        clearCacheAfter: true,
      },
    })
    rejects(() => apply({ plan: { schemaVersion: 99 }, options: {} }))
    rejects(() =>
      apply({
        applyId: '',
        plan: {
          schemaVersion: 1,
          migratorVersion: '0.1.0',
          generatedAt: '2026-12-21T00:00:00.000Z',
          sources: [],
          projects: [],
          sessions: [],
          bots: [],
          repoInitScripts: [],
          skipped: [],
          warnings: [],
        },
        options: {},
      }),
    )
    expect(posix['migration.cancelApply']({ applyId: 'apply-1' })).toEqual({ applyId: 'apply-1' })
    rejects(() => posix['migration.cancelApply']({ applyId: '' }))
  })

  it('validates git.amendCommit parameters strictly', () => {
    const amend = posix['git.amendCommit']
    const head = 'a'.repeat(40)
    expect(
      amend({
        projectPath: '/repo',
        message: 'fix: amend',
        paths: ['src/app.ts'],
        expectedHead: head,
        extra: 'ignored',
      }),
    ).toEqual({
      projectPath: '/repo',
      message: 'fix: amend',
      paths: ['src/app.ts'],
      expectedHead: head,
    })
    rejects(() => amend({ projectPath: '/repo', message: '   ', paths: ['a'], expectedHead: head }))
    rejects(() =>
      amend({ projectPath: '/repo', message: 'a\0b', paths: ['a'], expectedHead: head }),
    )
    rejects(() => amend({ projectPath: '/repo', message: 'ok', paths: [], expectedHead: head }))
    rejects(() => amend({ projectPath: '/repo', message: 'ok', paths: ['a'], expectedHead: 'abc' }))
    rejects(() => amend({ projectPath: '/repo', message: 'ok', paths: ['a'] }))
    rejects(() =>
      amend({ projectPath: 'relative', message: 'ok', paths: ['a'], expectedHead: head }),
    )
  })

  it('validates partialFiles strictly on git.commitChanges, git.amendCommit, and git.commitMessage (#11097)', () => {
    const commit = posix['git.commitChanges']
    const amend = posix['git.amendCommit']
    const msg = posix['git.commitMessage']
    const head = 'a'.repeat(40)
    const oldVer = 'b'.repeat(64)
    const newVer = 'c'.repeat(64)
    const change = {
      oldStart: 1,
      oldCount: 1,
      newStart: 1,
      newCount: 2,
      contentHash: 'd'.repeat(64),
    }
    const validPartial = {
      path: 'src/app.ts',
      oldPath: null,
      oldVersion: oldVer,
      newVersion: newVer,
      changes: [change],
      extra: 'stripped',
    }
    const expectedPartial = {
      path: 'src/app.ts',
      oldPath: null,
      oldVersion: oldVer,
      newVersion: newVer,
      changes: [change],
    }

    expect(
      commit({
        projectPath: '/repo',
        message: 'feat: partial',
        paths: ['src/app.ts', 'other.ts'],
        partialFiles: [validPartial],
      }),
    ).toEqual({
      projectPath: '/repo',
      message: 'feat: partial',
      paths: ['src/app.ts', 'other.ts'],
      partialFiles: [expectedPartial],
    })
    expect(
      amend({
        projectPath: '/repo',
        message: 'feat: amend partial',
        paths: ['src/app.ts'],
        expectedHead: head,
        partialFiles: [{ ...validPartial, oldVersion: null }],
      }),
    ).toEqual({
      projectPath: '/repo',
      message: 'feat: amend partial',
      paths: ['src/app.ts'],
      expectedHead: head,
      partialFiles: [{ ...expectedPartial, oldVersion: null }],
    })
    expect(
      msg({
        projectPath: '/repo',
        paths: ['src/app.ts'],
        partialFiles: [validPartial],
      }),
    ).toEqual({
      projectPath: '/repo',
      paths: ['src/app.ts'],
      partialFiles: [expectedPartial],
    })
    // Empty partialFiles array is omitted cleanly.
    expect(
      commit({ projectPath: '/repo', message: 'ok', paths: ['src/app.ts'], partialFiles: [] }),
    ).toEqual({ projectPath: '/repo', message: 'ok', paths: ['src/app.ts'] })

    // Partial file must appear in paths.
    rejects(() =>
      commit({
        projectPath: '/repo',
        message: 'ok',
        paths: ['other.ts'],
        partialFiles: [validPartial],
      }),
    )
    // Duplicate partial paths rejected.
    rejects(() =>
      commit({
        projectPath: '/repo',
        message: 'ok',
        paths: ['src/app.ts'],
        partialFiles: [validPartial, validPartial],
      }),
    )
    // Both versions null rejected.
    rejects(() =>
      commit({
        projectPath: '/repo',
        message: 'ok',
        paths: ['src/app.ts'],
        partialFiles: [{ ...validPartial, oldVersion: null, newVersion: null }],
      }),
    )
    // Malformed SHA-256 version rejected.
    rejects(() =>
      commit({
        projectPath: '/repo',
        message: 'ok',
        paths: ['src/app.ts'],
        partialFiles: [{ ...validPartial, oldVersion: 'not-sha' }],
      }),
    )
    // Empty or malformed changes rejected.
    rejects(() =>
      commit({
        projectPath: '/repo',
        message: 'ok',
        paths: ['src/app.ts'],
        partialFiles: [{ ...validPartial, changes: [] }],
      }),
    )
    rejects(() =>
      msg({
        projectPath: '/repo',
        paths: ['src/app.ts'],
        partialFiles: [{ ...validPartial, changes: [{ ...change, oldCount: 0, newCount: 0 }] }],
      }),
    )
    // Non-array partialFiles or path traversal rejected.
    rejects(() =>
      amend({
        projectPath: '/repo',
        message: 'ok',
        paths: ['src/app.ts'],
        expectedHead: head,
        partialFiles: 'bad',
      }),
    )
    rejects(() =>
      commit({
        projectPath: '/repo',
        message: 'ok',
        paths: ['src/app.ts'],
        partialFiles: [{ ...validPartial, oldPath: '../escape.ts' }],
      }),
    )
  })
})
