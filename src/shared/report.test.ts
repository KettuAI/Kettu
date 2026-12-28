import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { bugIssueUrl, FEATURE_ISSUE_URL } from './report'

const form = (name: string) =>
  readFileSync(new URL(`../../.github/ISSUE_TEMPLATE/${name}`, import.meta.url), 'utf8')

describe('bugIssueUrl', () => {
  // As the app's info arrives: with folders that name the user.
  const info = {
    version: '0.1.95-beta.1+2',
    system: 'Windows 11 (26300, x64) & co',
    userDataPath: '/Users/someone/Kettu',
    logsPath: '/Users/someone/Logs',
  }

  it('fills in only the version and system, under ids the form has', () => {
    const url = new URL(bugIssueUrl(info))
    expect(url.origin + url.pathname).toBe('https://github.com/KettuAI/Kettu/issues/new')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      template: 'bug.yml',
      version: info.version,
      os: info.system,
    })
    const bug = form('bug.yml')
    expect(bug).toMatch(/^ {4}id: version$/m)
    expect(bug).toMatch(/^ {4}id: os$/m)
  })

  it('tells the web client from its host', () => {
    const version = (web: string | null) =>
      new URL(bugIssueUrl(info, web)).searchParams.get('version')
    expect(version('0.1.94')).toBe('0.1.94 (web client), host 0.1.95-beta.1+2')
    expect(version(null)).toBe('(web client), host 0.1.95-beta.1+2')
  })

  it('opens the forms without details when there are none', () => {
    expect(new URL(bugIssueUrl(null)).search).toBe('?template=bug.yml')
    expect(FEATURE_ISSUE_URL).toBe('https://github.com/KettuAI/Kettu/discussions/categories/ideas')
    expect(form('config.yml')).toContain(FEATURE_ISSUE_URL)
  })
})
