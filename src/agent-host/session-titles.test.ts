import { describe, expect, it, vi } from 'vitest'
import { MAX_SESSION_TITLE_CONSTRAINTS_CHARS } from '@shared/settings'
import type { ThreadEntry } from '@shared/thread'
import type { AgentConnection } from './connection'
import {
  expectsNonLatinScript,
  formatSessionTitleConstraintsClause,
  listedTitle,
  localizeSessionTitle,
  localizeSessionTitleInstruction,
  regenerateSessionTitle,
  regenerateSessionTitleInstruction,
  sanitizeSessionTitleConstraints,
  sessionTitleInstruction,
  shouldLocalizeUpstreamTitle,
  TITLE_CONTEXT_CHARS,
  titleConversationContext,
  writeBranchSlug,
  writeSessionTitle,
} from './session-titles'

function makeRuntime(reply: string): {
  runtime: { connection: AgentConnection }
  collect: ReturnType<typeof vi.fn>
  removeHidden: ReturnType<typeof vi.fn>
} {
  const newSession = vi.fn().mockResolvedValue({
    sessionId: 'hidden-1',
    config: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gpt-5',
        choices: [
          { value: 'gpt-5', name: 'GPT-5' },
          { value: 'gpt-5-mini', name: 'GPT-5 Mini' },
        ],
      },
    ],
  })
  const setConfigOption = vi.fn().mockResolvedValue(undefined)
  const collect = vi.fn().mockResolvedValue([reply])
  const removeHidden = vi.fn().mockResolvedValue(undefined)
  const connection = {
    hiddenSessions: true,
    newSession,
    setConfigOption,
    collect,
    removeHidden,
    cancel: vi.fn().mockResolvedValue(undefined),
  } as unknown as AgentConnection
  return { runtime: { connection }, collect, removeHidden }
}

describe('a title an agent lists', () => {
  const index = '<kettu-memory>\nKettu keeps this memory.\n</kettu-memory>'

  it('leaves out what Kettu sent ahead of the first prompt', () => {
    expect(listedTitle(`${index}\n\nFix the build`, 'Fix the build')).toBeNull()
    expect(listedTitle(`${index}\n\nFix login`, 'Fix the build')).toBe('Fix login')
    expect(listedTitle('<kettu-memory> Kettu keeps this memory…', 'Fix the build')).toBeNull()
  })

  it('keeps a plain title and drops an empty one', () => {
    expect(listedTitle(' Fix login ', 'Fix the build')).toBe('Fix login')
    expect(listedTitle('  ', null)).toBeNull()
  })
})

describe('sessionTitleInstruction & writeSessionTitle', () => {
  it('instructs the model to write Simplified Chinese even for English-heavy first messages', async () => {
    const { runtime, collect, removeHidden } = makeRuntime('{"0":"排查 React API 超时错误"}')
    const title = await writeSessionTitle(runtime, {
      dir: '/tmp/reports',
      model: { small: true, model: 'gpt-5' },
      language: 'zh-CN',
      message: [
        {
          type: 'text',
          text:
            'Please check https://github.com/KettuAI/Kettu/pull/3486\n' +
            'Error: ETIMEDOUT at fetchUser (src/renderer/src/api/client.ts:42:11)\n' +
            '```tsx\nexport function Login() { return <div /> }\n```',
        },
      ],
      log: vi.fn(),
    })

    expect(title).toBe('排查 React API 超时错误')
    const prompt = collect.mock.calls[0]![1] as string
    expect(prompt).toContain('Simplified Chinese (BCP 47 tag zh-CN)')
    expect(prompt).toContain('URLs, stack traces, file paths, logs, or code')
    expect(prompt).toContain('PR, API, or React')
    expect(prompt).not.toContain("in the message's own language")
    expect(prompt).not.toContain('at most six words')
    expect(removeHidden).toHaveBeenCalledWith('hidden-1', expect.any(Function))
  })

  it('instructs the model to write English when the UI language is en', async () => {
    const { runtime, collect } = makeRuntime('{"0":"Fix React login timeout"}')
    const title = await writeSessionTitle(runtime, {
      dir: '/tmp/reports',
      model: { small: true, model: 'gpt-5' },
      language: 'en',
      message: [{ type: 'text', text: '帮忙排查一下 React 登录接口超时的问题' }],
      log: vi.fn(),
    })

    expect(title).toBe('Fix React login timeout')
    const prompt = collect.mock.calls[0]![1] as string
    expect(prompt).toContain('English (BCP 47 tag en)')
    expect(prompt).toContain('PR, API, or React')
  })

  it('supports arbitrary BCP 47 language tags and falls back gracefully when omitted', () => {
    expect(sessionTitleInstruction('ja')).toContain('Japanese (BCP 47 tag ja)')
    expect(sessionTitleInstruction('pt-BR')).toContain('the language with BCP 47 tag pt-BR')
    expect(sessionTitleInstruction()).toContain("in the message's own language")
  })

  it('keeps writeBranchSlug strictly English regardless of message language', async () => {
    const { runtime, collect } = makeRuntime('{"0":"fix-login-api-timeout"}')
    const slug = await writeBranchSlug(runtime, {
      dir: '/tmp/reports',
      model: { small: true, model: 'gpt-5' },
      message: [{ type: 'text', text: '修复中文界面下登录接口超时的问题' }],
      log: vi.fn(),
    })

    expect(slug).toBe('fix-login-api-timeout')
    const prompt = collect.mock.calls[0]![1] as string
    expect(prompt).toContain("in two to five English words whatever the message's language")
    expect(prompt).not.toContain('Simplified Chinese')
    expect(prompt).not.toContain('BCP 47')
  })
})

describe('shouldLocalizeUpstreamTitle & localizeSessionTitle (#3630)', () => {
  it('triggers only for obvious English natural-language phrases in non-English UI', () => {
    const localize = [
      'Friendly Casual Greeting',
      'Casual greeting',
      'Debug port isolation',
      'Fix login API timeout',
      'Fix PR #3486 regression',
      'Explain ESLint CI failure',
      'Summary of note.txt',
      "User's login flow",
      'Real-time chat sync',
      '🔥 Fix login timeout',
    ]
    for (const title of localize) {
      expect(shouldLocalizeUpstreamTitle(title, 'zh-CN'), title).toBe(true)
      expect(shouldLocalizeUpstreamTitle(title, 'zh-TW'), title).toBe(true)
      expect(shouldLocalizeUpstreamTitle(title, 'ja'), title).toBe(true)
      expect(shouldLocalizeUpstreamTitle(title, 'en'), `${title} in en`).toBe(false)
      expect(shouldLocalizeUpstreamTitle(title, 'en-US'), `${title} in en-US`).toBe(false)
      expect(shouldLocalizeUpstreamTitle(title, undefined), `${title} without lang`).toBe(false)
    }
  })

  it('skips titles already localized or consisting of short technical identifiers', () => {
    const keepAsIs = [
      '',
      '   ',
      '友好日常问候',
      '排查 React API 超时',
      '修复 PR #3486 问题',
      'ログイン修正',
      'Déboguer la connexion',
      'PR #3486',
      'ESLint CI',
      'v0.1.44',
      '#3630',
      'README.md',
      'src/agent-host/sessions.ts',
      'https://github.com/KettuAI/Kettu/pull/3486',
      'ETIMEDOUT',
      'TypeScript 6.0',
      'OAuth2 PKCE',
      'SQLite FTS5',
      'GitHub Actions',
      'Node.js API',
      'fix-login-api-timeout',
      'foo_bar',
      'React',
      'Greeting',
    ]
    for (const title of keepAsIs) {
      expect(shouldLocalizeUpstreamTitle(title, 'zh-CN'), title).toBe(false)
    }
  })

  it('identifies non-Latin target languages for localized output validation', () => {
    expect(expectsNonLatinScript('zh-CN')).toBe(true)
    expect(expectsNonLatinScript('ja')).toBe(true)
    expect(expectsNonLatinScript('ko-KR')).toBe(true)
    expect(expectsNonLatinScript('fr')).toBe(false)
    expect(expectsNonLatinScript('en')).toBe(false)
  })

  it('passes only the upstream title with target language rules and removes the hidden session', async () => {
    const { runtime, collect, removeHidden } = makeRuntime('{"0":"友好日常问候"}')
    const localized = await localizeSessionTitle(runtime, {
      dir: '/tmp/reports',
      model: { small: false, model: 'gpt-5-mini', pinned: true },
      title: 'Friendly Casual Greeting',
      language: 'zh-CN',
      log: vi.fn(),
    })

    expect(localized).toBe('友好日常问候')
    const prompt = collect.mock.calls[0]![1] as string
    expect(prompt).toContain('Simplified Chinese (BCP 47 tag zh-CN)')
    expect(prompt).toContain('Friendly Casual Greeting')
    expect(prompt).toContain('PR #3486')
    expect(localizeSessionTitleInstruction('ja')).toContain('Japanese (BCP 47 tag ja)')
    expect(removeHidden).toHaveBeenCalledWith('hidden-1', expect.any(Function))
  })
})

describe('custom session title naming constraints (#3815)', () => {
  it('keeps default prompts byte-for-byte unchanged when constraints are blank or whitespace-only', () => {
    const baseSession = sessionTitleInstruction('zh-CN')
    const baseLocalize = localizeSessionTitleInstruction('zh-CN')
    for (const empty of [undefined, '', '   ', '\n\t\r  ', '\u0000\u001b']) {
      expect(sanitizeSessionTitleConstraints(empty)).toBe('')
      expect(formatSessionTitleConstraintsClause(empty)).toBe('')
      expect(sessionTitleInstruction('zh-CN', empty)).toBe(baseSession)
      expect(localizeSessionTitleInstruction('zh-CN', empty)).toBe(baseLocalize)
    }
  })

  it('appends sanitized custom constraints before the final JSON contract for both generation and localization', async () => {
    const constraint = '始终使用简体中文，12 字以内，保留英文技术词'
    const { runtime: titleRuntime, collect: titleCollect } = makeRuntime('{"0":"修复 React 超时"}')
    const generated = await writeSessionTitle(titleRuntime, {
      dir: '/tmp/reports',
      model: { small: true, model: 'gpt-5' },
      language: 'zh-CN',
      constraints: constraint,
      message: [{ type: 'text', text: 'Fix React fetch timeout on login' }],
      log: vi.fn(),
    })
    expect(generated).toBe('修复 React 超时')
    const titlePrompt = titleCollect.mock.calls[0]![1] as string
    const constraintIdx = titlePrompt.indexOf(JSON.stringify(constraint))
    const jsonRuleIdx = titlePrompt.indexOf(
      'Answer with only a JSON object that maps each id to its title.',
    )
    expect(constraintIdx).toBeGreaterThan(-1)
    expect(jsonRuleIdx).toBeGreaterThan(constraintIdx)

    const { runtime: locRuntime, collect: locCollect } = makeRuntime('{"0":"排查端口隔离"}')
    const localized = await localizeSessionTitle(locRuntime, {
      dir: '/tmp/reports',
      model: { small: false, model: 'gpt-5-mini', pinned: true },
      title: 'Debug port isolation',
      language: 'zh-CN',
      constraints: constraint,
      log: vi.fn(),
    })
    expect(localized).toBe('排查端口隔离')
    const locPrompt = locCollect.mock.calls[0]![1] as string
    const locConstraintIdx = locPrompt.indexOf(JSON.stringify(constraint))
    const locJsonRuleIdx = locPrompt.indexOf(
      'Answer with only a JSON object that maps each id to its localized title.',
    )
    expect(locConstraintIdx).toBeGreaterThan(-1)
    expect(locJsonRuleIdx).toBeGreaterThan(locConstraintIdx)
  })

  it('sanitizes control characters, collapses line breaks, escapes quotes, and caps length on code-point boundaries', () => {
    const raw = '  Always use "Chinese"\n\t\r\u0000\u001b12 chars max\u2028with \\tech\\ terms  '
    const clean = sanitizeSessionTitleConstraints(raw)
    expect(clean).toBe('Always use "Chinese" 12 chars max with \\tech\\ terms')
    expect(clean).not.toMatch(/[\p{Cc}\u2028\u2029]/u)

    const instruction = sessionTitleInstruction('en', raw)
    expect(instruction).toContain(JSON.stringify(clean))
    expect(
      instruction.endsWith('Answer with only a JSON object that maps each id to its title.'),
    ).toBe(true)

    // Surrogate pairs (emoji, UTF-16 length 2) must not be split when capping at the max length.
    const withTrailingEmoji = `${'a'.repeat(MAX_SESSION_TITLE_CONSTRAINTS_CHARS - 1)}🚀extra`
    const capped = sanitizeSessionTitleConstraints(withTrailingEmoji)
    expect(capped.length).toBeLessThanOrEqual(MAX_SESSION_TITLE_CONSTRAINTS_CHARS)
    expect(capped).toBe('a'.repeat(MAX_SESSION_TITLE_CONSTRAINTS_CHARS - 1))
    expect([...capped].every((ch) => !/[\uD800-\uDFFF]/.test(ch))).toBe(true)
  })
})

describe('titleConversationContext & regenerateSessionTitle (#3827)', () => {
  const userEntry = (id: string, text: string, steered = false): ThreadEntry => ({
    id,
    kind: 'user',
    at: 1,
    content: [{ type: 'text', text }],
    ...(steered ? { steered: true } : {}),
  })

  const agentEntry = (id: string, markdown: string): ThreadEntry => ({
    id,
    kind: 'agent',
    at: 2,
    markdown,
    attachments: [],
    streaming: false,
  })

  it('extracts multi-turn conversation context including evolved topics and steered prompts', () => {
    const entries: ThreadEntry[] = [
      {
        id: 'u1',
        kind: 'user',
        at: 1,
        content: [{ type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: 'abc' } }],
      },
      agentEntry('a1', 'That screenshot shows an OAuth callback 500 error.'),
      userEntry('u2', 'Let us trace the invalid_state cookie bug in reverse proxy mode.'),
      userEntry('u2-steer', 'Also check SameSite settings.', true),
      agentEntry('a2', 'Fixed SameSite=Lax handling in session-cookie.ts and added unit tests.'),
    ]
    const context = titleConversationContext(entries)
    expect(context).toContain('OAuth callback 500 error')
    expect(context).toContain('invalid_state cookie bug')
    expect(context).toContain('Also check SameSite settings.')
    expect(context).toContain('Fixed SameSite=Lax handling')
  })

  it('bounds long conversations while keeping the opening request and newest turns', () => {
    const entries: ThreadEntry[] = [
      userEntry('u1', 'Initial exploration: investigate sidebar startup latency'),
      agentEntry('a1', 'Starting investigation.'),
    ]
    for (let i = 2; i <= 14; i++) {
      entries.push(userEntry(`u${i}`, `Turn ${i} details: ${'x'.repeat(500)}`))
      entries.push(agentEntry(`a${i}`, `Reply ${i}: ${'y'.repeat(400)}`))
    }
    entries.push(userEntry('u15', 'Final focus: migrate SQLite WAL checkpoints to worker thread'))
    entries.push(agentEntry('a15', 'Moved WAL checkpoints into the dedicated thread worker.'))

    const context = titleConversationContext(entries)
    expect(Array.from(context).length).toBeLessThanOrEqual(TITLE_CONTEXT_CHARS)
    expect(context).toContain('Initial exploration: investigate sidebar startup latency')
    expect(context).toContain('[... earlier turns omitted ...]')
    expect(context).toContain('Final focus: migrate SQLite WAL checkpoints to worker thread')
    expect(context).toContain('Moved WAL checkpoints into the dedicated thread worker.')
  })

  it('falls back to existing title/description when no transcript entries exist and returns empty otherwise', () => {
    expect(
      titleConversationContext([], {
        title: 'Debug port isolation',
        description: 'Inspect local loopback socket conflict',
      }),
    ).toBe(
      'Current title: Debug port isolation\nDescription: Inspect local loopback socket conflict',
    )

    // Default placeholder OpenCode title counts as untitled, not real content.
    expect(
      titleConversationContext([], {
        title: 'New session - 2026-12-03T19:00:00.000Z',
        description: null,
      }),
    ).toBe('')
    expect(titleConversationContext([])).toBe('')
  })

  it('passes conversation context, target UI language, and custom constraints to the lightweight model', async () => {
    const { runtime, collect, removeHidden } = makeRuntime('{"0":"修复 OAuth 回调状态异常"}')
    const constraint = '始终简体中文，12 字以内'
    const title = await regenerateSessionTitle(runtime, {
      dir: '/tmp/reports',
      model: { small: true, model: 'gpt-5' },
      context: 'User: Debug OAuth invalid_state\nAssistant: Fixed SameSite cookie handling.',
      language: 'zh-CN',
      constraints: constraint,
      log: vi.fn(),
    })

    expect(title).toBe('修复 OAuth 回调状态异常')
    const prompt = collect.mock.calls[0]![1] as string
    expect(prompt).toContain('Simplified Chinese (BCP 47 tag zh-CN)')
    expect(prompt).toContain('topic evolved across turns')
    expect(prompt).toContain('Debug OAuth invalid_state')
    expect(prompt).toContain(JSON.stringify(constraint))
    expect(regenerateSessionTitleInstruction()).toContain("in the conversation's own language")
    expect(removeHidden).toHaveBeenCalledWith('hidden-1', expect.any(Function))
  })
})
