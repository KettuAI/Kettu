import { describe, expect, it } from 'vitest'
import { slugOf } from './names'

describe('slugOf', () => {
  it('preserves word boundaries with hyphens for ordinary text', () => {
    expect(slugOf('Fix the login button')).toBe('fix-the-login-button')
    expect(slugOf('db-gov')).toBe('db-gov')
    expect(slugOf('Fix db-gov timeout')).toBe('fix-db-gov-timeout')
    expect(slugOf('fix_login_timeout (v2)')).toBe('fix-login-timeout-v2')
    expect(slugOf('UI/UX polish')).toBe('ui-ux-polish')
    expect(slugOf('HTTP/2 timeout')).toBe('http-2-timeout')
  })

  it('skips Windows and Unix path tokens and returns empty when nothing remains', () => {
    expect(slugOf('D:\\workspace\\sample-repo')).toBe('')
    expect(slugOf('D:/workspace/sample-repo')).toBe('')
    expect(slugOf('\\\\server\\share\\sample-repo')).toBe('')
    expect(slugOf('"C:\\Program Files\\My App\\sample-repo"')).toBe('')
    expect(slugOf('C:\\Users\\Alice Smith\\sample-repo')).toBe('')
    expect(slugOf('D:\\workspace\\项目-repo')).toBe('')
    expect(slugOf('/Users/dev/sample-repo')).toBe('')
    expect(slugOf('"/Users/Jane Doe/my project"')).toBe('')
    expect(slugOf('~/projects/sample-repo')).toBe('')
    expect(slugOf('./src/index.ts')).toBe('')
    expect(slugOf('../other-repo')).toBe('')
    expect(slugOf('file:///Users/dev/sample-repo')).toBe('')
    expect(slugOf('src/agent-host/worktrees/names.ts')).toBe('')
    expect(slugOf('看看D:\\workspace\\sample-repo的问题')).toBe('')
    expect(slugOf('查看 /Users/dev/sample-repo 的日志')).toBe('')
  })

  it('keeps surrounding task words when a prompt also mentions a path', () => {
    expect(slugOf('D:\\workspace\\sample-repo fix db-gov timeout')).toBe('fix-db-gov-timeout')
    expect(slugOf('Fix crash in /Users/dev/sample-repo')).toBe('fix-crash-in')
    expect(slugOf('Fix src/agent-host/worktrees/names.ts slug bug')).toBe('fix-slug-bug')
    expect(slugOf('"Fix login in D:\\workspace\\sample-repo"')).toBe('fix-login-in')
    expect(slugOf('看看/Users/dev/sample-repo 里的 db-gov 报错')).toBe('db-gov')
  })

  it('returns empty for non-ASCII or punctuation-only text', () => {
    expect(slugOf('')).toBe('')
    expect(slugOf('---')).toBe('')
    expect(slugOf('修复登录')).toBe('')
  })
})
