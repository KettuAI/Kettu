import { describe, expect, it } from 'vitest'
import {
  createProjectScriptId,
  MAX_PROJECT_SCRIPTS,
  parseProjectScripts,
  PROJECT_SCRIPT_COMMAND_MAX,
  PROJECT_SCRIPT_ID_RE,
  PROJECT_SCRIPT_NAME_MAX,
  projectScriptCommandProblem,
  validateProjectScript,
  validateProjectScripts,
} from './project-scripts'

describe('project-scripts 安全校验与容错解析', () => {
  it('校验合法单行与多行脚本并完成空白和换行归一化', () => {
    const single = validateProjectScript({
      id: 'dev_server-1',
      name: '  Dev Server  ',
      command: '  pnpm dev  ',
      icon: 'rocket',
    })
    expect(single).toEqual({
      ok: true,
      script: {
        id: 'dev_server-1',
        name: 'Dev Server',
        command: 'pnpm dev',
        icon: 'rocket',
      },
    })

    const multi = validateProjectScript({
      id: 'build-all',
      name: 'Build & Test',
      command: 'pnpm typecheck\r\npnpm test\r\n',
    })
    expect(multi).toEqual({
      ok: true,
      script: {
        id: 'build-all',
        name: 'Build & Test',
        command: 'pnpm typecheck\npnpm test',
      },
    })
  })

  it('拒绝非法 ID、空名称/超长名称、未知图标与危险控制/不可见注入字符', () => {
    expect(validateProjectScript(null).ok).toBe(false)
    expect(validateProjectScript({ id: '../bad', name: 'A', command: 'ls' }).ok).toBe(false)
    expect(validateProjectScript({ id: 'ok', name: '   ', command: 'ls' }).ok).toBe(false)
    expect(
      validateProjectScript({
        id: 'ok',
        name: 'x'.repeat(PROJECT_SCRIPT_NAME_MAX + 1),
        command: 'ls',
      }).ok,
    ).toBe(false)
    expect(validateProjectScript({ id: 'ok', name: 'Bad\nName', command: 'ls' }).ok).toBe(false)
    expect(validateProjectScript({ id: 'ok', name: 'Bad\u202eName', command: 'ls' }).ok).toBe(false)
    expect(
      validateProjectScript({ id: 'ok', name: 'Test', command: 'pnpm test', icon: 'invalid' }).ok,
    ).toBe(false)

    // 命令安全边界：拦截空命令、控制字符、ANSI 转义、零宽与双向欺骗字符、超长命令。
    for (const command of [
      '',
      '   \n  ',
      'echo hi\x1b[31m',
      'ls\x00/tmp',
      'rm -rf a\u202e',
      'pnpm\u200b dev',
      'a'.repeat(PROJECT_SCRIPT_COMMAND_MAX + 1),
    ]) {
      expect(projectScriptCommandProblem(command)).not.toBeNull()
      expect(validateProjectScript({ id: 'ok', name: 'Safe', command }).ok).toBe(false)
    }
  })

  it('validateProjectScripts 拦截重复 ID 与超过数量上限的列表', () => {
    expect(validateProjectScripts('not-a-list').ok).toBe(false)
    expect(
      validateProjectScripts([
        { id: 'dup', name: 'A', command: 'pnpm dev' },
        { id: 'dup', name: 'B', command: 'pnpm test' },
      ]).ok,
    ).toBe(false)

    const tooMany = Array.from({ length: MAX_PROJECT_SCRIPTS + 1 }, (_, i) => ({
      id: `s_${i}`,
      name: `Script ${i}`,
      command: `echo ${i}`,
    }))
    expect(validateProjectScripts(tooMany).ok).toBe(false)

    const atLimit = tooMany.slice(0, MAX_PROJECT_SCRIPTS)
    const ok = validateProjectScripts(atLimit)
    expect(ok.ok).toBe(true)
  })

  it('parseProjectScripts 读取持久化数据时容错丢弃损坏项并保留有效脚本', () => {
    const parsed = parseProjectScripts([
      { id: 'a', name: 'Dev', command: 'pnpm dev', icon: 'play' },
      { id: 'bad id', name: 'Broken', command: 'ls' },
      { id: 'a', name: 'Duplicate', command: 'pnpm test' },
      { id: 'b', name: 'Injected', command: 'ls\u202e' },
      { id: 'c', name: 'Lint', command: 'pnpm lint' },
    ])
    expect(parsed).toEqual([
      { id: 'a', name: 'Dev', command: 'pnpm dev', icon: 'play' },
      { id: 'c', name: 'Lint', command: 'pnpm lint' },
    ])
  })

  it('createProjectScriptId 生成符合校验规则的唯一 ID', () => {
    const first = createProjectScriptId()
    const second = createProjectScriptId()
    expect(PROJECT_SCRIPT_ID_RE.test(first)).toBe(true)
    expect(PROJECT_SCRIPT_ID_RE.test(second)).toBe(true)
    expect(first).not.toBe(second)
  })
})
