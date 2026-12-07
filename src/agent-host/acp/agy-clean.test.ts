import { describe, expect, it, vi } from 'vitest'
import type { ProgramOptions, ProgramRun } from '../adapter-install'
import { TextRing } from '../ring'
import { agyDirectCli, createAgySessionCleaner } from './agy-clean'

function fakeRun(
  partial: Partial<Omit<ProgramRun, 'output'>> & { outputText?: string },
): ProgramRun {
  const output = new TextRing(4096)
  if (partial.outputText) output.push(partial.outputText)
  return {
    code: partial.code ?? 0,
    signal: partial.signal ?? null,
    ...(partial.error ? { error: partial.error } : {}),
    timedOut: partial.timedOut ?? false,
    aborted: partial.aborted ?? false,
    output,
    stdout: partial.stdout ?? '',
  }
}

describe('agyDirectCli', () => {
  it('提取直接可执行路径并过滤 acp 与 --gemini-dir 参数', () => {
    expect(
      agyDirectCli({
        command: '/bin/node',
        args: ['router.js', '/usr/local/bin/agy', 'acp'],
        env: {},
        shell: false,
        display: {
          command: '/usr/local/bin/agy',
          args: ['acp', '--gemini-dir', '/custom/.gemini', '--extra'],
          env: {},
        },
      }),
    ).toEqual({
      program: '/usr/local/bin/agy',
      args: ['--extra'],
    })
  })
})

describe('createAgySessionCleaner', () => {
  it('调用 agy conversations clean --yes 并清理残留的 brain 目录', async () => {
    const calls: ProgramOptions[] = []
    const removed: string[] = []
    const clean = createAgySessionCleaner({
      program: '/usr/local/bin/agy',
      env: { PATH: '/usr/local/bin' },
      home: '/accounts/agy-work',
      platform: 'darwin',
      run: async (opts) => {
        calls.push(opts)
        return fakeRun({
          code: 0,
          stdout: 'Deleted 1 conversation(s), reclaimed 448.0 KB.\n',
        })
      },
      removeDir: async (dir) => {
        removed.push(dir)
      },
      retryDelaysMs: [0],
    })

    await clean('1737c55d-d1ed-4b5d-a56e-86b78bddec0f')

    expect(calls).toHaveLength(1)
    expect(calls[0]!.program).toBe('/usr/local/bin/agy')
    expect(calls[0]!.args).toEqual([
      'conversations',
      'clean',
      '--yes',
      '1737c55d-d1ed-4b5d-a56e-86b78bddec0f',
    ])
    expect(calls[0]!.cwd).toBe('/accounts/agy-work')
    expect(calls[0]!.env.HOME).toBe('/accounts/agy-work')
    expect(calls[0]!.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
    expect(removed).toEqual([
      '/accounts/agy-work/.gemini/antigravity-cli/brain/1737c55d-d1ed-4b5d-a56e-86b78bddec0f',
    ])
  })

  it('会话未落盘（not found）时视为幂等成功并清理 brain 目录', async () => {
    const removeDir = vi.fn(async () => {})
    const clean = createAgySessionCleaner({
      program: '/usr/local/bin/agy',
      home: '/home/tester',
      platform: 'linux',
      run: async () =>
        fakeRun({
          code: 1,
          outputText: 'Error: conversation "abc-123" not found\n',
        }),
      removeDir,
      retryDelaysMs: [0],
    })

    await expect(clean('abc-123')).resolves.toBeUndefined()
    expect(removeDir).toHaveBeenCalledWith('/home/tester/.gemini/antigravity-cli/brain/abc-123')
  })

  it('首次遇到活跃会话跳过时自动退避重试并在成功时清理完成', async () => {
    let attempts = 0
    const removeDir = vi.fn(async () => {})
    const clean = createAgySessionCleaner({
      program: '/usr/local/bin/agy',
      home: '/home/tester',
      platform: 'darwin',
      run: async () => {
        attempts += 1
        if (attempts === 1) {
          return fakeRun({
            code: 0,
            stdout: 'Skipped 1 active conversation.\nDeleted 0 conversation(s).\n',
          })
        }
        return fakeRun({
          code: 0,
          stdout: 'Deleted 1 conversation(s), reclaimed 120 KB.\n',
        })
      },
      removeDir,
      retryDelaysMs: [0, 0],
    })

    await clean('ses-retry-1')
    expect(attempts).toBe(2)
    expect(removeDir).toHaveBeenCalledTimes(1)
  })

  it('拒绝包含路径穿越字符的非法会话 ID', async () => {
    const run = vi.fn()
    const clean = createAgySessionCleaner({
      program: '/usr/local/bin/agy',
      run,
    })

    await expect(clean('../escape')).rejects.toThrow(/unsafe Antigravity session id/)
    expect(run).not.toHaveBeenCalled()
  })

  it('在 Windows 下归一化禁用自动更新环境变量并生成 Win32 brain 路径', async () => {
    const calls: ProgramOptions[] = []
    const removed: string[] = []
    const clean = createAgySessionCleaner({
      program: 'C:\\agy\\agy.exe',
      env: { agy_cli_disable_auto_update: 'false' },
      home: 'C:\\Users\\Alice',
      platform: 'win32',
      run: async (opts) => {
        calls.push(opts)
        return fakeRun({ code: 0, stdout: 'Deleted 1 conversation(s).\n' })
      },
      removeDir: async (dir) => {
        removed.push(dir)
      },
    })

    await clean('win-ses-1')
    expect(calls[0]!.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
    expect(calls[0]!.env.agy_cli_disable_auto_update).toBeUndefined()
    expect(calls[0]!.env.USERPROFILE).toBe('C:\\Users\\Alice')
    expect(removed).toEqual(['C:\\Users\\Alice\\.gemini\\antigravity-cli\\brain\\win-ses-1'])
  })
})
