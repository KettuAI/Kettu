import { describe, expect, it } from 'vitest'
import { isGitHubReferenceMutationToolTitle, isPullRequestCreationToolTitle } from './events'

describe('tool names in titles', () => {
  it('knows a tool that opens a pull request, with or without the names of its server', () => {
    for (const title of [
      'create_pull_request',
      'createPullRequest',
      'mcp__github__create_pull_request',
      'mcp__claude_ai__git_hub__create_pull_request',
      'github: create_pull_request',
      'github/tools.create_pull_request',
      'plugin:git__hub：createPullRequest',
    ])
      expect(isPullRequestCreationToolTitle(title), title).toBe(true)
    for (const title of [
      'mcp__github__get_pull_request',
      'mcp__github__create_pull_requests',
      '__create_pull_request',
      'read create pull request',
    ])
      expect(isPullRequestCreationToolTitle(title), title).toBe(false)
  })

  it('knows a tool that changes a pull request or an issue', () => {
    for (const title of ['mcp__github__merge_pull_request', 'github.tools/updateIssue'])
      expect(isGitHubReferenceMutationToolTitle(title), title).toBe(true)
    expect(isGitHubReferenceMutationToolTitle('mcp__github__list_issue')).toBe(false)
  })

  it('reads a name with very many parts in one go', () => {
    const names = 'a__'.repeat(20_000)
    const started = performance.now()
    expect(isPullRequestCreationToolTitle(`${names}create_pull_request`)).toBe(true)
    expect(isPullRequestCreationToolTitle(`${names}read_file`)).toBe(false)
    expect(isGitHubReferenceMutationToolTitle(`${names}merge_issue`)).toBe(true)
    expect(isGitHubReferenceMutationToolTitle(`${names}read_file`)).toBe(false)
    expect(performance.now() - started).toBeLessThan(1_000)
  })
})
