import { describe, expect, it, vi } from 'vitest'
import type { AgentConnection } from './connection'
import {
  listedTitle,
  sessionTitleInstruction,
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
