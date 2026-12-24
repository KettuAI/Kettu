import { describe, expect, it } from 'vitest'
import {
  gitlabHostKey,
  gitlabLoginCommand,
  isMergeRequest,
  isPullRequestReadyToMerge,
  pullRequestNumberPrefix,
  remoteCommitUrl,
  remoteHostOf,
} from '@shared/git'
import type { Exec, ExecResult } from './exec'
import { viewCurrentMergeRequest } from './glab'
import {
  classifyGlabFailure,
  envKnownGitlabHosts,
  gitlabEnvForRemote,
  listBranchMergeRequestsArgs,
  mapMergeRequest,
  parseGlabConfigHosts,
  parseMergeRequestUrl,
  pickBranchMergeRequest,
  viewMergeRequestArgs,
} from './gitlab'
import {
  parseExactCommitRefOid,
  parseGitlabRemote,
  parseGitRemote,
  parseGlabVersion,
  parseKnownGitlabHost,
  resolvePushTarget,
} from './parse'
import { createGitService } from './service'

function ok(stdout: string): ExecResult {
  return { code: 0, stdout, stderr: '', failure: null, message: '' }
}

function fail(code: number, stderr: string, stdout = ''): ExecResult {
  return { code, stdout, stderr, failure: null, message: stderr }
}

describe('Self-hosted GitLab remote parsing and hosting abstraction', () => {
  it('parses gitlab.com and self-hosted GitLab HTTPS/HTTP/SSH URLs including nested subgroups', () => {
    expect(parseGitlabRemote('https://gitlab.com/acme/kettu.git')).toEqual({
      host: 'gitlab.com',
      webOrigin: 'https://gitlab.com',
      glabHost: 'gitlab.com',
      namespace: 'acme',
      repo: 'kettu',
      fullPath: 'acme/kettu',
      projectPath: 'acme/kettu',
    })

    expect(parseGitlabRemote('https://gitlab.example.com/org/sub1/sub2/repo.git')).toEqual({
      host: 'gitlab.example.com',
      webOrigin: 'https://gitlab.example.com',
      glabHost: 'gitlab.example.com',
      namespace: 'org/sub1/sub2',
      repo: 'repo',
      fullPath: 'org/sub1/sub2/repo',
      projectPath: 'org/sub1/sub2/repo',
    })

    expect(parseGitlabRemote('https://gitlab.example.com/org/a/b/c/service/')).toEqual({
      host: 'gitlab.example.com',
      webOrigin: 'https://gitlab.example.com',
      glabHost: 'gitlab.example.com',
      namespace: 'org/a/b/c',
      repo: 'service',
      fullPath: 'org/a/b/c/service',
      projectPath: 'org/a/b/c/service',
    })

    expect(parseGitlabRemote('git@gitlab.example.com:org/sub1/sub2/repo.git')).toEqual({
      host: 'gitlab.example.com',
      webOrigin: 'https://gitlab.example.com',
      glabHost: 'gitlab.example.com',
      namespace: 'org/sub1/sub2',
      repo: 'repo',
      fullPath: 'org/sub1/sub2/repo',
      projectPath: 'org/sub1/sub2/repo',
    })

    expect(parseGitlabRemote('git@my-gitlab.corp.local:/team/core/api.git')).toEqual({
      host: 'my-gitlab.corp.local',
      webOrigin: 'https://my-gitlab.corp.local',
      glabHost: 'my-gitlab.corp.local',
      namespace: 'team/core',
      repo: 'api',
      fullPath: 'team/core/api',
      projectPath: 'team/core/api',
    })
  })

  it('handles custom HTTPS/HTTP ports, custom SSH ports, credentials, and altssh.gitlab.com', () => {
    expect(
      parseGitlabRemote('https://oauth2:glpat-secret@gitlab.example.com:8443/org/sub1/repo.git'),
    ).toEqual({
      host: 'gitlab.example.com',
      webOrigin: 'https://gitlab.example.com:8443',
      glabHost: 'https://gitlab.example.com:8443',
      namespace: 'org/sub1',
      repo: 'repo',
      fullPath: 'org/sub1/repo',
      projectPath: 'org/sub1/repo',
    })

    expect(parseGitlabRemote('http://gitlab.internal:8080/org/sub1/sub2/repo.git')).toEqual({
      host: 'gitlab.internal',
      webOrigin: 'http://gitlab.internal:8080',
      glabHost: 'http://gitlab.internal:8080',
      namespace: 'org/sub1/sub2',
      repo: 'repo',
      fullPath: 'org/sub1/sub2/repo',
      projectPath: 'org/sub1/sub2/repo',
    })

    // Default ports normalize out of webOrigin while preserving http scheme.
    expect(parseGitlabRemote('https://gitlab.example.com:443/org/repo.git')).toEqual({
      host: 'gitlab.example.com',
      webOrigin: 'https://gitlab.example.com',
      glabHost: 'gitlab.example.com',
      namespace: 'org',
      repo: 'repo',
      fullPath: 'org/repo',
      projectPath: 'org/repo',
    })
    expect(parseGitlabRemote('http://gitlab.internal:80/org/repo.git')).toEqual({
      host: 'gitlab.internal',
      webOrigin: 'http://gitlab.internal',
      glabHost: 'http://gitlab.internal',
      namespace: 'org',
      repo: 'repo',
      fullPath: 'org/repo',
      projectPath: 'org/repo',
    })

    // Custom SSH port must not bleed into webOrigin or glabHost.
    expect(parseGitlabRemote('ssh://git@gitlab.example.com:2222/org/sub1/sub2/repo.git')).toEqual({
      host: 'gitlab.example.com',
      webOrigin: 'https://gitlab.example.com',
      glabHost: 'gitlab.example.com',
      namespace: 'org/sub1/sub2',
      repo: 'repo',
      fullPath: 'org/sub1/sub2/repo',
      projectPath: 'org/sub1/sub2/repo',
    })

    expect(parseGitlabRemote('ssh://git@altssh.gitlab.com:443/org/sub/repo.git')).toEqual({
      host: 'gitlab.com',
      webOrigin: 'https://gitlab.com',
      glabHost: 'gitlab.com',
      namespace: 'org/sub',
      repo: 'repo',
      fullPath: 'org/sub/repo',
      projectPath: 'org/sub/repo',
    })
  })

  it('recognizes custom domains without "gitlab" via knownHosts and inherits web origin for SSH', () => {
    const knownHosts = ['http://git.corp.internal:8080', 'code.acme.cn', 'https://[fd00::1]:8443']

    expect(
      parseGitlabRemote('ssh://git@git.corp.internal:2222/org/sub1/sub2/repo.git', { knownHosts }),
    ).toEqual({
      host: 'git.corp.internal',
      webOrigin: 'http://git.corp.internal:8080',
      glabHost: 'http://git.corp.internal:8080',
      namespace: 'org/sub1/sub2',
      repo: 'repo',
      fullPath: 'org/sub1/sub2/repo',
      projectPath: 'org/sub1/sub2/repo',
    })

    expect(parseGitlabRemote('git@code.acme.cn:platform/api.git', { knownHosts })).toEqual({
      host: 'code.acme.cn',
      webOrigin: 'https://code.acme.cn',
      glabHost: 'code.acme.cn',
      namespace: 'platform',
      repo: 'api',
      fullPath: 'platform/api',
      projectPath: 'platform/api',
    })

    expect(parseGitlabRemote('https://[fd00::1]:8443/team/sub/app.git', { knownHosts })).toEqual({
      host: '[fd00::1]',
      webOrigin: 'https://[fd00::1]:8443',
      glabHost: 'https://[fd00::1]:8443',
      namespace: 'team/sub',
      repo: 'app',
      fullPath: 'team/sub/app',
      projectPath: 'team/sub/app',
    })
  })

  it('rejects non-GitLab, local, malformed, and unsafe URLs', () => {
    const nonGitlab = [
      'https://github.com/acme/repo.git',
      'git@github.com:acme/repo.git',
      'ssh://git@ssh.github.com:443/acme/repo.git',
      'https://bitbucket.org/acme/repo.git',
      'git@bitbucket.org:acme/repo.git',
      'https://gitee.com/acme/repo.git',
      'https://codeberg.org/acme/repo.git',
      'https://dev.azure.com/org/proj/_git/repo',
      'https://git.sr.ht/~user/repo',
      'https://git-codecommit.us-east-1.amazonaws.com/v1/repos/app',
      // Unconfigured custom domains without "gitlab" are not guessed as GitLab.
      'https://git.corp.internal/org/repo.git',
      'https://git.corp.internal/org/sub1/sub2/repo.git',
      // Local / Windows / unsupported schemes.
      '/Users/dev/gitlab/org/repo.git',
      './org/repo.git',
      'file:///Users/dev/gitlab/org/repo.git',
      'C:\\Users\\dev\\repo',
      'C:org/repo.git',
      'git://gitlab.example.com/org/repo.git',
      'ftp://gitlab.example.com/org/repo.git',
      // Invalid paths, traversal, route separators, and ports.
      'https://gitlab.example.com/only-one-segment.git',
      'https://gitlab.example.com/org/../secret/repo.git',
      'https://gitlab.example.com/org//repo.git',
      'https://gitlab.example.com/org/repo/-/merge_requests/12',
      'https://gitlab.example.com/-org/repo.git',
      'https://gitlab.example.com:0/org/repo.git',
      'https://gitlab.example.com:99999/org/repo.git',
      'https://gitlab.example.com:/org/repo.git',
      'https://gitlab.example.com/org/repo.git?token=1',
      'https://gitlab.example.com/org/repo.git#readme',
      '',
    ]

    for (const url of nonGitlab) {
      expect(parseGitlabRemote(url), `expected null for ${url}`).toBeNull()
    }

    // Known excluded hosts remain excluded even if accidentally present in knownHosts.
    expect(
      parseGitlabRemote('https://github.com/acme/repo.git', { knownHosts: ['github.com'] }),
    ).toBeNull()
    expect(parseKnownGitlabHost('github.com')).toBeNull()
  })

  it('resolves unified hosting-provider metadata, commit URLs, push targets, and glab versions', () => {
    const gh = parseGitRemote('git@github.com:acme/kettu.git')
    expect(gh).toEqual({
      provider: 'github',
      host: 'github.com',
      owner: 'acme',
      repo: 'kettu',
      webUrl: 'https://github.com/acme/kettu',
    })

    const gl = parseGitRemote('ssh://git@gitlab.corp.internal:2222/org/sub1/sub2/repo.git')
    expect(gl).toEqual({
      provider: 'gitlab',
      host: 'gitlab.corp.internal',
      webOrigin: 'https://gitlab.corp.internal',
      glabHost: 'gitlab.corp.internal',
      namespace: 'org/sub1/sub2',
      repo: 'repo',
      fullPath: 'org/sub1/sub2/repo',
      projectPath: 'org/sub1/sub2/repo',
      webUrl: 'https://gitlab.corp.internal/org/sub1/sub2/repo',
    })

    expect(parseGitRemote('https://bitbucket.org/acme/repo.git')).toBeNull()

    const remote = {
      name: 'origin',
      url: 'https://gitlab.corp.internal:8443/org/sub1/repo.git',
      github: null,
      gitlab: parseGitlabRemote('https://gitlab.corp.internal:8443/org/sub1/repo.git'),
    }
    expect(remoteHostOf(remote)?.webUrl).toBe('https://gitlab.corp.internal:8443/org/sub1/repo')
    expect(remoteCommitUrl(remote, 'abc1234')).toBe(
      'https://gitlab.corp.internal:8443/org/sub1/repo/-/commit/abc1234',
    )
    expect(gitlabLoginCommand(remote.gitlab!)).toBe(
      'glab auth login --hostname gitlab.corp.internal:8443',
    )
    expect(gitlabHostKey(remote.gitlab!)).toBe('https://gitlab.corp.internal:8443')

    const push = resolvePushTarget(
      [
        ['remote.origin.url', 'ssh://git@gitlab.corp.internal:2222/org/sub1/repo.git'],
        ['branch.feat/mr.remote', 'origin'],
        ['branch.feat/mr.merge', 'refs/heads/feat/mr'],
      ],
      'feat/mr',
    )
    expect(push).toEqual({
      kind: 'remote',
      remote: 'origin',
      github: null,
      gitlab: {
        host: 'gitlab.corp.internal',
        webOrigin: 'https://gitlab.corp.internal',
        glabHost: 'gitlab.corp.internal',
        namespace: 'org/sub1',
        repo: 'repo',
        fullPath: 'org/sub1/repo',
        projectPath: 'org/sub1/repo',
      },
      branch: 'feat/mr',
      setUpstream: false,
    })

    expect(parseGlabVersion('glab 1.53.0 (2025-02-12)\n')).toBe('1.53.0')
    expect(parseGlabVersion('glab version 1.48.0 (2024-10-01)')).toBe('1.48.0')
    expect(parseGlabVersion('gh version 2.70.0')).toBeNull()
  })
})

describe('glab config, env targeting, and read-only MR mapping', () => {
  it('extracts hosts from glab config.yml without exposing tokens', () => {
    const yaml = `
git_protocol: ssh
hosts:
  git.corp.internal:
    api_protocol: https
    api_host: git.corp.internal
    token: glpat-super-secret-value
  ssh.git.example.org:
    api_protocol: https
    api_host: code.example.org
    token: glpat-another-secret
  10.0.1.50:8080:
    api_protocol: http
    token: glpat-third-secret
`
    const hosts = parseGlabConfigHosts(yaml)
    expect(hosts).toEqual([
      {
        host: 'git.corp.internal',
        webOrigin: 'https://git.corp.internal',
        glabHost: 'git.corp.internal',
      },
      {
        host: 'ssh.git.example.org',
        webOrigin: 'https://code.example.org',
        glabHost: 'ssh.git.example.org',
      },
      {
        host: '10.0.1.50',
        hostPort: '10.0.1.50:8080',
        webOrigin: 'http://10.0.1.50:8080',
        glabHost: 'http://10.0.1.50:8080',
      },
    ])
    expect(JSON.stringify(hosts)).not.toContain('glpat-')
    expect(parseGlabConfigHosts(':\ninvalid: [yaml')).toEqual([])
  })

  it('builds safe glab mr list arguments and preserves matching GITLAB_HOST overrides', () => {
    const remote = parseGitlabRemote('ssh://git@gitlab.corp.internal:2222/org/sub1/sub2/repo.git')!
    expect(gitlabEnvForRemote(remote, {})).toEqual({ GITLAB_HOST: 'gitlab.corp.internal' })
    expect(listBranchMergeRequestsArgs(remote, 'feat/self-hosted', {})).toEqual([
      'mr',
      'list',
      '--all',
      '--source-branch=feat/self-hosted',
      '--per-page=10',
      '--output=json',
      '--repo=https://gitlab.corp.internal/org/sub1/sub2/repo',
    ])

    // Preserves custom protocol/port when user's GITLAB_HOST already targets the same hostname.
    const sameHostEnv = { GITLAB_HOST: 'http://gitlab.corp.internal:8080' }
    expect(gitlabEnvForRemote(remote, sameHostEnv)).toEqual({
      GITLAB_HOST: 'http://gitlab.corp.internal:8080',
    })
    expect(listBranchMergeRequestsArgs(remote, 'feat/self-hosted', sameHostEnv)).toContain(
      '--repo=http://gitlab.corp.internal:8080/org/sub1/sub2/repo',
    )

    // Another port the remote names itself is another server.
    const otherPort = parseGitlabRemote('https://gitlab.corp.internal:9443/org/repo.git')!
    expect(gitlabEnvForRemote(otherPort, sameHostEnv)).toEqual({
      GITLAB_HOST: 'https://gitlab.corp.internal:9443',
    })

    // Overrides GITLAB_HOST when user's env points at a different instance.
    const otherHostEnv = { GITLAB_HOST: 'gitlab.other.example' }
    expect(gitlabEnvForRemote(remote, otherHostEnv)).toEqual({
      GITLAB_HOST: 'gitlab.corp.internal',
    })
    expect(envKnownGitlabHosts(otherHostEnv)).toEqual([{ host: 'gitlab.other.example' }])

    // Rejects NUL bytes in branch name.
    expect(() => listBranchMergeRequestsArgs(remote, 'bad\0branch')).toThrow()

    // Builds safe glab mr view arguments and rejects invalid IIDs.
    expect(viewMergeRequestArgs(remote, 42, {})).toEqual([
      'mr',
      'view',
      '42',
      '--output=json',
      '--repo=https://gitlab.corp.internal/org/sub1/sub2/repo',
    ])
    expect(viewMergeRequestArgs(remote, 42, sameHostEnv)).toEqual([
      'mr',
      'view',
      '42',
      '--output=json',
      '--repo=http://gitlab.corp.internal:8080/org/sub1/sub2/repo',
    ])
    expect(() => viewMergeRequestArgs(remote, 0)).toThrow()
    expect(() => viewMergeRequestArgs(remote, -3)).toThrow()
    expect(() => viewMergeRequestArgs(remote, 1.5)).toThrow()
  })

  it('maps GitLab MR payloads across states, nested subgroups, pipelines, and rejects unsafe URLs', () => {
    expect(
      parseMergeRequestUrl(
        'https://gitlab.example.com:8443/org/sub1/sub2/repo/-/merge_requests/42',
      ),
    ).toEqual({
      owner: 'org/sub1/sub2',
      repo: 'repo',
      number: 42,
    })
    expect(parseMergeRequestUrl('http://gitlab.local:8080/org/repo/merge_requests/7')).toEqual({
      owner: 'org',
      repo: 'repo',
      number: 7,
    })
    expect(parseMergeRequestUrl('javascript:alert(1)')).toBeNull()
    expect(
      parseMergeRequestUrl('https://user:pass@gitlab.example.com/org/repo/-/merge_requests/1'),
    ).toBeNull()

    const mapped = mapMergeRequest({
      iid: 42,
      title: 'Draft: Add self-hosted GitLab MR support',
      state: 'opened',
      draft: true,
      web_url: 'https://gitlab.example.com:8443/org/sub1/sub2/repo/-/merge_requests/42',
      source_branch: 'feat/gitlab-mr',
      target_branch: 'main',
      sha: 'deadbeef1234',
      author: { username: 'alice', name: 'Alice', bot: false },
      created_at: '2026-10-01T10:00:00Z',
      updated_at: '2026-10-01T12:00:00Z',
      merged_at: null,
      closed_at: null,
      has_conflicts: false,
      detailed_merge_status: 'draft_status',
      changes_count: '5',
      head_pipeline: {
        status: 'success',
        web_url: 'https://gitlab.example.com:8443/org/sub1/sub2/repo/-/pipelines/999',
        started_at: '2026-10-01T11:55:00Z',
        finished_at: '2026-10-01T11:58:00Z',
      },
    })

    expect(isMergeRequest(mapped)).toBe(true)
    expect(pullRequestNumberPrefix(mapped)).toBe('!')
    expect(mapped).toEqual({
      provider: 'gitlab',
      url: 'https://gitlab.example.com:8443/org/sub1/sub2/repo/-/merge_requests/42',
      owner: 'org/sub1/sub2',
      repo: 'repo',
      number: 42,
      title: 'Draft: Add self-hosted GitLab MR support',
      state: 'draft',
      head: 'feat/gitlab-mr',
      base: 'main',
      headOid: 'deadbeef1234',
      checks: {
        state: 'passing',
        passed: 1,
        failed: 0,
        pending: 0,
        runs: [
          {
            name: 'Pipeline',
            outcome: 'passed',
            url: 'https://gitlab.example.com:8443/org/sub1/sub2/repo/-/pipelines/999',
            startedAt: Date.parse('2026-10-01T11:55:00Z'),
            completedAt: Date.parse('2026-10-01T11:58:00Z'),
          },
        ],
      },
      review: null,
      mergeable: 'blocked',
      updatedAt: Date.parse('2026-10-01T12:00:00Z'),
      author: { login: 'alice', name: 'Alice', bot: false },
      createdAt: Date.parse('2026-10-01T10:00:00Z'),
      mergedAt: null,
      closedAt: null,
      additions: 0,
      deletions: 0,
      changedFiles: 5,
    })

    // Legacy work_in_progress, merged, closed, and conflicting merge statuses.
    const legacyDraft = mapMergeRequest({
      iid: 10,
      title: 'WIP: Legacy GitLab',
      state: 'opened',
      work_in_progress: true,
      web_url: 'http://gitlab.local:8080/team/app/-/merge_requests/10',
      source_branch: 'wip/legacy',
      target_branch: 'main',
      has_conflicts: true,
    })
    expect(legacyDraft.state).toBe('draft')
    expect(legacyDraft.mergeable).toBe('conflicting')

    const merged = mapMergeRequest({
      iid: 11,
      title: 'Ship feature',
      state: 'merged',
      draft: false,
      web_url: 'https://gitlab.example.com/team/app/-/merge_requests/11',
      source_branch: 'feat/ship',
      target_branch: 'main',
      merged_at: '2026-10-02T08:00:00Z',
    })
    expect(merged.state).toBe('merged')
    expect(merged.mergedAt).toBe(Date.parse('2026-10-02T08:00:00Z'))

    expect(() =>
      mapMergeRequest({ iid: 1, title: 'Bad', state: 'opened', web_url: 'javascript:alert(1)' }),
    ).toThrow()
    expect(() => mapMergeRequest(null)).toThrow()
  })

  it('selects the highest-priority MR for a branch and ignores unrelated source branches', () => {
    const picked = pickBranchMergeRequest(
      [
        {
          iid: 5,
          title: 'Old closed attempt',
          state: 'closed',
          web_url: 'https://gitlab.example.com/org/sub/repo/-/merge_requests/5',
          source_branch: 'feat/auth',
          target_branch: 'main',
          updated_at: '2026-10-05T10:00:00Z',
        },
        {
          iid: 99,
          title: 'Other branch open MR',
          state: 'opened',
          draft: false,
          web_url: 'https://gitlab.example.com/org/sub/repo/-/merge_requests/99',
          source_branch: 'feat/other',
          target_branch: 'main',
          updated_at: '2026-10-06T10:00:00Z',
        },
        {
          iid: 8,
          title: 'Earlier merged MR',
          state: 'merged',
          web_url: 'https://gitlab.example.com/org/sub/repo/-/merge_requests/8',
          source_branch: 'feat/auth',
          target_branch: 'main',
          updated_at: '2026-10-04T10:00:00Z',
        },
        {
          iid: 12,
          title: 'Active draft MR',
          state: 'opened',
          draft: true,
          web_url: 'https://gitlab.example.com/org/sub/repo/-/merge_requests/12',
          source_branch: 'feat/auth',
          target_branch: 'main',
          updated_at: '2026-10-03T10:00:00Z',
        },
      ],
      'feat/auth',
    )
    expect(picked?.number).toBe(12)
    expect(picked?.state).toBe('draft')

    expect(pickBranchMergeRequest([], 'feat/auth')).toBeNull()
    expect(() => pickBranchMergeRequest({ not: 'an array' }, 'feat/auth')).toThrow()
  })

  it('classifies glab errors cleanly and handles missing/unauthenticated glab in viewCurrentMergeRequest', async () => {
    const remote = parseGitlabRemote('https://gitlab.example.com/org/sub1/repo.git')!

    expect(
      classifyGlabFailure({
        code: null,
        stdout: '',
        stderr: '',
        failure: 'not-found',
        message: '',
      }),
    ).toBe('not-installed')
    expect(
      classifyGlabFailure({ code: null, stdout: '', stderr: '', failure: 'timeout', message: '' }),
    ).toBe('transient')
    expect(
      classifyGlabFailure(
        fail(1, 'GET https://gitlab.example.com/api/v4/projects: 401 Unauthorized'),
      ),
    ).toBe('signed-out')
    expect(classifyGlabFailure(fail(1, 'ERROR: No token found. Run `glab auth login`'))).toBe(
      'signed-out',
    )
    expect(classifyGlabFailure(fail(1, 'dial tcp: i/o timeout'))).toBe('transient')

    const missingExec: Exec = async () => ({
      code: null,
      stdout: '',
      stderr: '',
      failure: 'not-found',
      message: 'glab was not found on PATH',
    })
    const missing = await viewCurrentMergeRequest(missingExec, '/repo', remote, 'feat/x')
    expect(missing).toMatchObject({ ok: false, reason: 'not-installed' })

    const signedOutExec: Exec = async () => fail(1, '401 Unauthorized: invalid_token')
    const signedOut = await viewCurrentMergeRequest(signedOutExec, '/repo', remote, 'feat/x')
    expect(signedOut).toMatchObject({ ok: false, reason: 'signed-out' })

    const emptyExec: Exec = async () => ok('[]')
    const empty = await viewCurrentMergeRequest(emptyExec, '/repo', remote, 'feat/x')
    expect(empty).toEqual({ ok: true, value: null })

    const badJsonExec: Exec = async () => ok('not-json')
    const badJson = await viewCurrentMergeRequest(badJsonExec, '/repo', remote, 'feat/x')
    expect(badJson).toMatchObject({ ok: false, reason: 'failed' })
  })

  it('fetches full single-MR details via glab mr view when glab mr list omits head_pipeline', async () => {
    const remote = parseGitlabRemote('https://gitlab.example.com/org/sub1/repo.git')!
    const basicMr = {
      iid: 77,
      title: 'Add pipeline status enrichment',
      state: 'opened',
      draft: false,
      web_url: 'https://gitlab.example.com/org/sub1/repo/-/merge_requests/77',
      source_branch: 'feat/ci-view',
      target_branch: 'main',
      sha: 'c'.repeat(40),
      author: { username: 'alice', name: 'Alice', bot: false },
      created_at: '2026-12-10T10:00:00Z',
      updated_at: '2026-12-10T11:00:00Z',
      has_conflicts: false,
      merge_status: 'can_be_merged',
      detailed_merge_status: 'mergeable',
    }

    const runScenario = async (viewPayload: Record<string, unknown>) => {
      const calls: Array<{ args: readonly string[]; env?: NodeJS.ProcessEnv }> = []
      const exec: Exec = async (_cmd, args, opts) => {
        calls.push({ args, env: opts.env })
        if (args[0] === 'mr' && args[1] === 'list') return ok(JSON.stringify([basicMr]))
        if (args[0] === 'mr' && args[1] === 'view') {
          return ok(JSON.stringify({ ...basicMr, ...viewPayload }))
        }
        return fail(1, `unexpected args: ${args.join(' ')}`)
      }
      const outcome = await viewCurrentMergeRequest(exec, '/repo', remote, 'feat/ci-view')
      return { outcome, calls }
    }

    // 1. Running pipeline even when detailed_merge_status is "mergeable": Checks card visible, NOT ready to merge.
    const running = await runScenario({
      changes_count: '4',
      head_pipeline: {
        id: 1001,
        status: 'running',
        web_url: 'https://gitlab.example.com/org/sub1/repo/-/pipelines/1001',
        started_at: '2026-12-10T11:01:00Z',
        finished_at: null,
      },
    })
    expect(running.calls).toHaveLength(2)
    expect(running.calls[1]!.args).toEqual([
      'mr',
      'view',
      '77',
      '--output=json',
      '--repo=https://gitlab.example.com/org/sub1/repo',
    ])
    expect(running.outcome.ok).toBe(true)
    if (!running.outcome.ok || !running.outcome.value) throw new Error('expected MR')
    expect(running.outcome.value.changedFiles).toBe(4)
    expect(running.outcome.value.checks).toEqual({
      state: 'pending',
      passed: 0,
      failed: 0,
      pending: 1,
      runs: [
        {
          name: 'Pipeline',
          outcome: 'pending',
          url: 'https://gitlab.example.com/org/sub1/repo/-/pipelines/1001',
          startedAt: Date.parse('2026-12-10T11:01:00Z'),
          completedAt: null,
        },
      ],
    })
    expect(
      running.outcome.value.checks.passed +
        running.outcome.value.checks.failed +
        running.outcome.value.checks.pending,
    ).toBe(1)
    expect(isPullRequestReadyToMerge(running.outcome.value)).toBe(false)

    // 2. Passed pipeline: Checks card visible, ready to merge.
    const passed = await runScenario({
      changes_count: '4',
      head_pipeline: {
        id: 1001,
        status: 'success',
        web_url: 'https://gitlab.example.com/org/sub1/repo/-/pipelines/1001',
        started_at: '2026-12-10T11:01:00Z',
        finished_at: '2026-12-10T11:04:00Z',
      },
    })
    expect(passed.outcome.ok).toBe(true)
    if (!passed.outcome.ok || !passed.outcome.value) throw new Error('expected MR')
    expect(passed.outcome.value.checks.state).toBe('passing')
    expect(passed.outcome.value.checks.passed).toBe(1)
    expect(passed.outcome.value.checks.unknown).toBeUndefined()
    expect(passed.outcome.value.mergeable).toBe('clean')
    expect(isPullRequestReadyToMerge(passed.outcome.value)).toBe(true)

    // 3. Failed pipeline: Checks card visible with failing state, NOT ready to merge.
    const failed = await runScenario({
      changes_count: '4',
      detailed_merge_status: 'ci_must_pass',
      head_pipeline: {
        id: 1002,
        status: 'failed',
        web_url: 'https://gitlab.example.com/org/sub1/repo/-/pipelines/1002',
        started_at: '2026-12-10T11:05:00Z',
        finished_at: '2026-12-10T11:06:00Z',
      },
    })
    expect(failed.outcome.ok).toBe(true)
    if (!failed.outcome.ok || !failed.outcome.value) throw new Error('expected MR')
    expect(failed.outcome.value.checks.state).toBe('failing')
    expect(failed.outcome.value.checks.failed).toBe(1)
    expect(failed.outcome.value.checks.runs[0]?.outcome).toBe('failed')
    expect(isPullRequestReadyToMerge(failed.outcome.value)).toBe(false)

    // 4. Genuine no-CI repository: single-MR payload explicitly returns head_pipeline: null.
    const noCi = await runScenario({
      changes_count: '2',
      head_pipeline: null,
      pipeline: null,
    })
    expect(noCi.outcome.ok).toBe(true)
    if (!noCi.outcome.ok || !noCi.outcome.value) throw new Error('expected MR')
    expect(noCi.outcome.value.checks).toEqual({
      state: 'none',
      passed: 0,
      failed: 0,
      pending: 0,
      runs: [],
    })
    expect(noCi.outcome.value.checks.unknown).toBeUndefined()
    expect(noCi.outcome.value.mergeable).toBe('clean')
    expect(noCi.outcome.value.changedFiles).toBe(2)
    expect(isPullRequestReadyToMerge(noCi.outcome.value)).toBe(true)
  })

  it('does not falsely report readyToMerge when glab mr view fails or CI status is incomplete/checking', async () => {
    const remote = parseGitlabRemote('https://gitlab.example.com/org/sub1/repo.git')!
    const baseListMr = {
      iid: 88,
      title: 'Keep mergeability conservative on missing CI',
      state: 'opened',
      draft: false,
      web_url: 'https://gitlab.example.com/org/sub1/repo/-/merge_requests/88',
      source_branch: 'feat/fallback',
      target_branch: 'main',
      sha: 'd'.repeat(40),
      has_conflicts: false,
      merge_status: 'can_be_merged',
      detailed_merge_status: 'mergeable',
    }

    // 1. glab mr view fails (HTTP 500): falls back to list MR with unknown CI status, NOT ready to merge.
    const viewFailsExec: Exec = async (_cmd, args) => {
      if (args[1] === 'list') return ok(JSON.stringify([baseListMr]))
      return fail(1, '500 Internal Server Error')
    }
    const viewFailed = await viewCurrentMergeRequest(
      viewFailsExec,
      '/repo',
      remote,
      'feat/fallback',
    )
    expect(viewFailed.ok).toBe(true)
    if (!viewFailed.ok || !viewFailed.value) throw new Error('expected fallback MR')
    expect(viewFailed.value.number).toBe(88)
    expect(viewFailed.value.checks).toEqual({
      state: 'none',
      unknown: true,
      passed: 0,
      failed: 0,
      pending: 0,
      runs: [],
    })
    expect(viewFailed.value.mergeable).toBe('unknown')
    expect(isPullRequestReadyToMerge(viewFailed.value)).toBe(false)

    // 2. Older glab mr list emits head_pipeline: null and glab mr view fails: still treated as unknown CI.
    const listNullViewFailsExec: Exec = async (_cmd, args) => {
      if (args[1] === 'list') return ok(JSON.stringify([{ ...baseListMr, head_pipeline: null }]))
      return { code: null, stdout: '', stderr: '', failure: 'timeout', message: 'timed out' }
    }
    const listNullFallback = await viewCurrentMergeRequest(
      listNullViewFailsExec,
      '/repo',
      remote,
      'feat/fallback',
    )
    expect(listNullFallback.ok).toBe(true)
    if (!listNullFallback.ok || !listNullFallback.value) throw new Error('expected fallback MR')
    expect(listNullFallback.value.checks.unknown).toBe(true)
    expect(listNullFallback.value.mergeable).toBe('unknown')
    expect(isPullRequestReadyToMerge(listNullFallback.value)).toBe(false)

    // 3. glab mr view fails while list detailed_merge_status is ci_still_running: synthesizes pending pipeline check.
    const ciRunningFallbackExec: Exec = async (_cmd, args) => {
      if (args[1] === 'list') {
        return ok(JSON.stringify([{ ...baseListMr, detailed_merge_status: 'ci_still_running' }]))
      }
      return fail(1, 'dial tcp: i/o timeout')
    }
    const ciRunningFallback = await viewCurrentMergeRequest(
      ciRunningFallbackExec,
      '/repo',
      remote,
      'feat/fallback',
    )
    expect(ciRunningFallback.ok).toBe(true)
    if (!ciRunningFallback.ok || !ciRunningFallback.value) throw new Error('expected fallback MR')
    expect(ciRunningFallback.value.checks).toEqual({
      state: 'pending',
      passed: 0,
      failed: 0,
      pending: 1,
      runs: [
        { name: 'Pipeline', outcome: 'pending', url: null, startedAt: null, completedAt: null },
      ],
    })
    expect(ciRunningFallback.value.mergeable).toBe('blocked')
    expect(isPullRequestReadyToMerge(ciRunningFallback.value)).toBe(false)

    // 4. glab mr view returns payload without head_pipeline/pipeline or mismatched IID/URL: never falsely ready.
    const strippedViewExec: Exec = async (_cmd, args) => {
      if (args[1] === 'list') return ok(JSON.stringify([{ ...baseListMr, head_pipeline: null }]))
      return ok(JSON.stringify(baseListMr))
    }
    const strippedView = await viewCurrentMergeRequest(
      strippedViewExec,
      '/repo',
      remote,
      'feat/fallback',
    )
    expect(strippedView.ok).toBe(true)
    if (!strippedView.ok || !strippedView.value) throw new Error('expected MR')
    expect(strippedView.value.checks.unknown).toBe(true)
    expect(strippedView.value.mergeable).toBe('unknown')
    expect(isPullRequestReadyToMerge(strippedView.value)).toBe(false)

    const mismatchedUrlViewExec: Exec = async (_cmd, args) => {
      if (args[1] === 'list') return ok(JSON.stringify([baseListMr]))
      return ok(
        JSON.stringify({
          ...baseListMr,
          web_url: 'https://gitlab.example.com/org/sub1/repo/-/merge_requests/99',
          head_pipeline: null,
        }),
      )
    }
    const mismatchedUrlView = await viewCurrentMergeRequest(
      mismatchedUrlViewExec,
      '/repo',
      remote,
      'feat/fallback',
    )
    expect(mismatchedUrlView.ok).toBe(true)
    if (!mismatchedUrlView.ok || !mismatchedUrlView.value) throw new Error('expected MR')
    expect(mismatchedUrlView.value.checks.unknown).toBe(true)
    expect(mismatchedUrlView.value.mergeable).toBe('unknown')
    expect(isPullRequestReadyToMerge(mismatchedUrlView.value)).toBe(false)

    // 5. detailed_merge_status checking/unchecked/preparing/ci_must_pass does not fall through to legacy merge_status.
    for (const status of ['checking', 'unchecked', 'preparing', 'merge_status_checking']) {
      const mr = mapMergeRequest({
        ...baseListMr,
        head_pipeline: null,
        detailed_merge_status: status,
        merge_status: 'can_be_merged',
      })
      expect(mr.mergeable, `expected unknown for ${status}`).toBe('unknown')
      expect(isPullRequestReadyToMerge(mr), `expected not ready for ${status}`).toBe(false)
    }

    const ciMustPass = mapMergeRequest({
      ...baseListMr,
      head_pipeline: null,
      detailed_merge_status: 'ci_must_pass',
      merge_status: 'can_be_merged',
    })
    expect(ciMustPass.mergeable).toBe('blocked')
    expect(isPullRequestReadyToMerge(ciMustPass)).toBe(false)

    // 6. Unrecognized pipeline status object does not falsely confirm no-CI.
    const unknownPipelineStatus = mapMergeRequest({
      ...baseListMr,
      head_pipeline: { id: 99, status: '' },
    })
    expect(unknownPipelineStatus.checks.unknown).toBe(true)
    expect(unknownPipelineStatus.mergeable).toBe('unknown')
    expect(isPullRequestReadyToMerge(unknownPipelineStatus)).toBe(false)

    // 7. Conflicts and review_required from list payload stay preserved when glab mr view fails.
    const conflictFallbackExec: Exec = async (_cmd, args) => {
      if (args[1] === 'list') {
        return ok(
          JSON.stringify([
            { ...baseListMr, has_conflicts: true, detailed_merge_status: 'conflict' },
          ]),
        )
      }
      return fail(1, '502 Bad Gateway')
    }
    const conflictFallback = await viewCurrentMergeRequest(
      conflictFallbackExec,
      '/repo',
      remote,
      'feat/fallback',
    )
    expect(conflictFallback.ok).toBe(true)
    if (!conflictFallback.ok || !conflictFallback.value) throw new Error('expected MR')
    expect(conflictFallback.value.mergeable).toBe('conflicting')
    expect(isPullRequestReadyToMerge(conflictFallback.value)).toBe(false)
  })
})

describe('GitService read-only self-hosted GitLab MR polling', () => {
  function createFakeGitExec(options: {
    remoteUrl: string
    branch: string
    configuredUpstream?: boolean
    remoteBranchOid?: string | null
    remoteBranchCounts?: string
    glabVersion?: ExecResult
    glabMrList?: (args: readonly string[], env?: NodeJS.ProcessEnv) => ExecResult
    glabMrView?: (args: readonly string[], env?: NodeJS.ProcessEnv) => ExecResult
  }): { exec: Exec; glabCalls: Array<{ args: readonly string[]; env?: NodeJS.ProcessEnv }> } {
    const glabCalls: Array<{ args: readonly string[]; env?: NodeJS.ProcessEnv }> = []
    const oid = 'a'.repeat(40)
    const configuredUpstream = options.configuredUpstream ?? true
    const exec: Exec = async (cmd, args, opts) => {
      if (cmd === 'git') {
        if (args[0] === '--version') return ok('git version 2.47.0\n')
        if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return ok('/fake-gitlab-repo\n/fake-gitlab-repo/.git\n/fake-gitlab-repo/.git\n')
        }
        if (args[0] === 'status') {
          return ok(
            [
              `# branch.oid ${oid}`,
              `# branch.head ${options.branch}`,
              ...(configuredUpstream
                ? [`# branch.upstream origin/${options.branch}`, '# branch.ab +0 -0']
                : []),
              '',
            ].join('\0'),
          )
        }
        if (args[0] === 'config') {
          return ok(
            [
              `remote.origin.url\n${options.remoteUrl}`,
              ...(configuredUpstream
                ? [
                    `branch.${options.branch}.remote\norigin`,
                    `branch.${options.branch}.merge\nrefs/heads/${options.branch}`,
                  ]
                : []),
              '',
            ].join('\0'),
          )
        }
        if (args[0] === 'for-each-ref') {
          const targetRef = `refs/remotes/origin/${options.branch}`
          if (args.includes(targetRef)) {
            return options.remoteBranchOid
              ? ok(`${targetRef}\0commit\0${options.remoteBranchOid}\0\n`)
              : ok('')
          }
          return ok(
            'refs/remotes/origin/HEAD\0refs/remotes/origin/main\nrefs/remotes/origin/main\0\n',
          )
        }
        if (args[0] === 'rev-list') {
          if (options.remoteBranchCounts && args.some((arg) => arg.includes('...HEAD'))) {
            return ok(options.remoteBranchCounts)
          }
          return ok('0\t1\n')
        }
        if (args[0] === 'log') return ok(`${oid}\x00feat: work\x001730000000\n`)
        return ok('')
      }
      if (cmd === 'gh') {
        return { code: null, stdout: '', stderr: '', failure: 'not-found', message: 'not found' }
      }
      if (cmd === 'glab') {
        if (args[0] === '--version') {
          return options.glabVersion ?? ok('glab 1.53.0 (2025-02-12)\n')
        }
        glabCalls.push({ args, env: opts.env })
        if (args[0] === 'mr' && args[1] === 'view') {
          return options.glabMrView
            ? options.glabMrView(args, opts.env)
            : fail(1, 'unexpected glab mr view call')
        }
        return options.glabMrList ? options.glabMrList(args, opts.env) : ok('[]')
      }
      return fail(1, `unexpected command: ${cmd}`)
    }
    return { exec, glabCalls }
  }

  it('discovers the current branch MR on a self-hosted GitLab nested subgroup via glab list + view', async () => {
    const basicMr = {
      iid: 314,
      title: 'Support self-hosted GitLab MR lookup',
      state: 'opened',
      draft: false,
      web_url: 'https://git.acme.internal/platform/core/backend/service/-/merge_requests/314',
      source_branch: 'feat/4989',
      target_branch: 'main',
      sha: 'b'.repeat(40),
      author: { username: 'dev', name: 'Dev' },
      created_at: '2026-12-01T10:00:00Z',
      updated_at: '2026-12-01T11:00:00Z',
      detailed_merge_status: 'mergeable',
    }
    const { exec, glabCalls } = createFakeGitExec({
      remoteUrl: 'ssh://git@git.acme.internal:2222/platform/core/backend/service.git',
      branch: 'feat/4989',
      glabMrList: () => ok(JSON.stringify([basicMr])),
      glabMrView: () =>
        ok(
          JSON.stringify({
            ...basicMr,
            changes_count: '3',
            head_pipeline: null,
          }),
        ),
    })

    const service = createGitService(
      { env: { GITLAB_HOST: 'git.acme.internal' }, log: () => {} },
      { exec },
    )
    try {
      const status = await service.status('/fake-gitlab-repo')
      expect(status.remote?.github).toBeNull()
      expect(status.remote?.gitlab).toEqual({
        host: 'git.acme.internal',
        webOrigin: 'https://git.acme.internal',
        glabHost: 'git.acme.internal',
        namespace: 'platform/core/backend',
        repo: 'service',
        fullPath: 'platform/core/backend/service',
        projectPath: 'platform/core/backend/service',
      })

      const mr = await service.currentPullRequest('/fake-gitlab-repo')
      expect(mr).toMatchObject({
        provider: 'gitlab',
        owner: 'platform/core/backend',
        repo: 'service',
        number: 314,
        title: 'Support self-hosted GitLab MR lookup',
        state: 'open',
        head: 'feat/4989',
        base: 'main',
        mergeable: 'clean',
        changedFiles: 3,
        checks: { state: 'none', passed: 0, failed: 0, pending: 0, runs: [] },
        url: 'https://git.acme.internal/platform/core/backend/service/-/merge_requests/314',
      })
      expect(isPullRequestReadyToMerge(mr!)).toBe(true)
      expect(glabCalls).toHaveLength(2)
      expect(glabCalls[0]!.env).toEqual({ GITLAB_HOST: 'git.acme.internal' })
      expect(glabCalls[0]!.args).toContain(
        '--repo=https://git.acme.internal/platform/core/backend/service',
      )
      expect(glabCalls[1]!.env).toEqual({ GITLAB_HOST: 'git.acme.internal' })
      expect(glabCalls[1]!.args).toEqual([
        'mr',
        'view',
        '314',
        '--output=json',
        '--repo=https://git.acme.internal/platform/core/backend/service',
      ])

      const tools = await service.tools()
      expect(tools.glab?.state).toBe('ready')
      expect(tools.glab?.version).toBe('1.53.0')
      expect(tools.glab?.hosts?.['git.acme.internal']?.state).toBe('ready')
    } finally {
      await service.dispose()
    }
  })

  it('surfaces a running head_pipeline from glab mr view so GitService does not report readyToMerge', async () => {
    const basicMr = {
      iid: 706,
      title: 'Pipeline running on self-hosted GitLab',
      state: 'opened',
      draft: false,
      web_url: 'https://git.acme.internal/platform/core/backend/service/-/merge_requests/706',
      source_branch: 'fix/7706',
      target_branch: 'main',
      sha: 'e'.repeat(40),
      created_at: '2026-12-20T01:00:00Z',
      updated_at: '2026-12-20T01:05:00Z',
      detailed_merge_status: 'mergeable',
    }
    const { exec } = createFakeGitExec({
      remoteUrl: 'https://git.acme.internal/platform/core/backend/service.git',
      branch: 'fix/7706',
      glabMrList: () => ok(JSON.stringify([basicMr])),
      glabMrView: () =>
        ok(
          JSON.stringify({
            ...basicMr,
            changes_count: '2',
            head_pipeline: {
              id: 888,
              status: 'running',
              web_url: 'https://git.acme.internal/platform/core/backend/service/-/pipelines/888',
              started_at: '2026-12-20T01:05:00Z',
              finished_at: null,
            },
          }),
        ),
    })

    const service = createGitService(
      { env: { GITLAB_HOST: 'git.acme.internal' }, log: () => {} },
      { exec },
    )
    try {
      const mr = await service.currentPullRequest('/fake-gitlab-repo')
      expect(mr).not.toBeNull()
      expect(mr!.checks.state).toBe('pending')
      expect(mr!.checks.pending).toBe(1)
      expect(mr!.checks.runs).toHaveLength(1)
      expect(mr!.changedFiles).toBe(2)
      expect(isPullRequestReadyToMerge(mr!)).toBe(false)
    } finally {
      await service.dispose()
    }
  })

  it('records signed-out host state cleanly when glab is unauthenticated', async () => {
    const { exec } = createFakeGitExec({
      remoteUrl: 'https://gitlab.corp.local:8443/org/sub/repo.git',
      branch: 'feat/auth',
      glabMrList: () => fail(1, 'GET /api/v4/projects: 401 Unauthorized'),
    })

    const service = createGitService({ env: {}, log: () => {} }, { exec })
    try {
      const mr = await service.currentPullRequest('/fake-gitlab-repo')
      expect(mr).toBeNull()
      const tools = await service.tools()
      expect(tools.glab?.state).toBe('ready')
      expect(tools.glab?.hosts?.['https://gitlab.corp.local:8443']?.state).toBe('signed-out')
    } finally {
      await service.dispose()
    }
  })

  it('skips glab MR lookup cleanly when glab is not installed', async () => {
    const { exec, glabCalls } = createFakeGitExec({
      remoteUrl: 'https://gitlab.corp.local/org/sub/repo.git',
      branch: 'feat/no-glab',
      glabVersion: {
        code: null,
        stdout: '',
        stderr: '',
        failure: 'not-found',
        message: 'glab was not found on PATH',
      },
    })

    const service = createGitService({ env: {}, log: () => {} }, { exec })
    try {
      const mr = await service.currentPullRequest('/fake-gitlab-repo')
      expect(mr).toBeNull()
      expect(glabCalls).toHaveLength(0)
      const tools = await service.tools()
      expect(tools.glab).toEqual({ state: 'not-installed', version: null })
    } finally {
      await service.dispose()
    }
  })

  it('detects a pushed GitLab branch without local upstream tracking as published alongside its open MR (#7707)', async () => {
    const oid = 'a'.repeat(40)
    const mrPayload = {
      iid: 77,
      title: 'Pushed without -u',
      state: 'opened',
      draft: false,
      web_url: 'https://git.acme.internal/platform/service/-/merge_requests/77',
      source_branch: 'feat/no-u',
      target_branch: 'main',
      sha: oid,
      created_at: '2026-12-20T01:00:00Z',
      updated_at: '2026-12-20T01:05:00Z',
      detailed_merge_status: 'mergeable',
      changes_count: '1',
      head_pipeline: {
        id: 101,
        status: 'success',
        web_url: 'https://git.acme.internal/platform/service/-/pipelines/101',
      },
    }
    const { exec } = createFakeGitExec({
      remoteUrl: 'https://git.acme.internal/platform/service.git',
      branch: 'feat/no-u',
      configuredUpstream: false,
      remoteBranchOid: oid,
      glabMrList: () => ok(JSON.stringify([mrPayload])),
      glabMrView: () => ok(JSON.stringify(mrPayload)),
    })

    const service = createGitService(
      { env: { GITLAB_HOST: 'git.acme.internal' }, log: () => {} },
      { exec },
    )
    try {
      const status = await service.status('/fake-gitlab-repo')
      expect(status.upstream).toEqual({ name: 'origin/feat/no-u', ahead: 0, behind: 0 })
      expect(status.push).toMatchObject({
        kind: 'remote',
        remote: 'origin',
        branch: 'feat/no-u',
        setUpstream: false,
      })
      expect(status.commits).toEqual([expect.objectContaining({ oid, pushed: true })])

      const mr = await service.currentPullRequest('/fake-gitlab-repo')
      expect(mr).not.toBeNull()
      expect(mr!.number).toBe(77)
      expect(isPullRequestReadyToMerge(mr!)).toBe(true)
    } finally {
      await service.dispose()
    }
  })

  it('keeps an unpushed local branch without remote-tracking ref marked unpublished (#7707)', async () => {
    const oid = 'a'.repeat(40)
    const { exec } = createFakeGitExec({
      remoteUrl: 'https://git.acme.internal/platform/service.git',
      branch: 'feat/local-only',
      configuredUpstream: false,
      remoteBranchOid: null,
    })

    const service = createGitService(
      { env: { GITLAB_HOST: 'git.acme.internal' }, log: () => {} },
      { exec },
    )
    try {
      const status = await service.status('/fake-gitlab-repo')
      expect(status.upstream).toBeNull()
      expect(status.push).toMatchObject({
        kind: 'remote',
        remote: 'origin',
        branch: 'feat/local-only',
        setUpstream: true,
      })
      expect(status.commits).toEqual([expect.objectContaining({ oid, pushed: false })])
    } finally {
      await service.dispose()
    }
  })
})

describe('resolvePushTarget and parseExactCommitRefOid without upstream tracking (#7707)', () => {
  it('sets setUpstream: false when remoteBranchExists is true without local branch tracking config', () => {
    const entries: [string, string][] = [
      ['remote.origin.url', 'https://gitlab.example.com/org/repo.git'],
    ]
    expect(resolvePushTarget(entries, 'feat/no-u')).toMatchObject({
      kind: 'remote',
      remote: 'origin',
      branch: 'feat/no-u',
      setUpstream: true,
    })
    expect(resolvePushTarget(entries, 'feat/no-u', undefined, true)).toMatchObject({
      kind: 'remote',
      remote: 'origin',
      branch: 'feat/no-u',
      setUpstream: false,
    })

    // Triangular pushDefault without branch.<name>.remote also respects remoteBranchExists.
    const triangular: [string, string][] = [
      ['remote.origin.url', 'https://github.com/upstream/repo.git'],
      ['remote.fork.url', 'https://github.com/me/repo.git'],
      ['remote.pushdefault', 'fork'],
    ]
    expect(resolvePushTarget(triangular, 'feat/fork', undefined, false)).toMatchObject({
      kind: 'remote',
      remote: 'fork',
      github: { owner: 'me', repo: 'repo' },
      branch: 'feat/fork',
      setUpstream: true,
    })
    expect(resolvePushTarget(triangular, 'feat/fork', undefined, true)).toMatchObject({
      kind: 'remote',
      remote: 'fork',
      github: { owner: 'me', repo: 'repo' },
      branch: 'feat/fork',
      setUpstream: false,
    })

    // Explicit mismatched upstream tracking still follows push.default even if remoteBranchExists is true.
    const mismatched: [string, string][] = [
      ['remote.origin.url', 'https://github.com/octo/repo.git'],
      ['branch.feat/x.remote', 'origin'],
      ['branch.feat/x.merge', 'refs/heads/main'],
    ]
    expect(resolvePushTarget(mismatched, 'feat/x', undefined, true)).toEqual({
      kind: 'otherName',
      upstream: 'origin/main',
    })
  })

  it('extracts only exact case-sensitive commit ref OIDs and rejects prefixes, case mismatches, and symrefs', () => {
    const sha1 = '1'.repeat(40)
    const sha256 = '2'.repeat(64)
    expect(
      parseExactCommitRefOid(
        [
          `refs/remotes/origin/feat/sub\0commit\0${sha1}\0`,
          `refs/remotes/origin/Feat\0commit\0${sha1}\0`,
          `refs/remotes/origin/feat\0tag\0${sha1}\0`,
          `refs/remotes/origin/feat\0commit\0${sha1}\0refs/remotes/origin/main`,
        ].join('\n'),
        'refs/remotes/origin/feat',
      ),
    ).toBeNull()

    expect(
      parseExactCommitRefOid(
        [
          `refs/remotes/origin/feat/sub\0commit\0${sha1}\0`,
          `refs/remotes/origin/feat\0commit\0${sha256}\0\r`,
        ].join('\n'),
        'refs/remotes/origin/feat',
      ),
    ).toBe(sha256)

    // Non-matching or malformed output (such as partial ref format without objecttype/oid) yields null.
    expect(
      parseExactCommitRefOid('refs/remotes/origin/main\0\n', 'refs/remotes/origin/main'),
    ).toBeNull()
  })

  it('maps GitLab MR reviewers, approved_by, and pipelineId cleanly', () => {
    const mapped = mapMergeRequest({
      iid: 9,
      title: 'feat(refund): lock orders',
      state: 'opened',
      web_url: 'https://gitlab.example.com/team/app/-/merge_requests/9',
      source_branch: 'feat/refund',
      target_branch: 'main',
      sha: 'c'.repeat(40),
      author: { username: 'lin', name: 'Lin Chen' },
      reviewers: [
        {
          username: 'mia',
          name: 'Mia Zhou',
          avatar_url: 'https://gitlab.example.com/uploads/mia.png',
          merge_request_interaction: { review_state: 'UNREVIEWED' },
        },
        {
          username: 'sam',
          name: 'Sam Park',
          merge_request_interaction: { review_state: 'REQUESTED_CHANGES' },
        },
        { username: 'lin', name: 'Lin Chen' },
      ],
      approved_by: [{ user: { username: 'alex', name: 'Alex Wu' } }],
      head_pipeline: {
        id: 7788,
        status: 'failed',
        web_url: 'https://gitlab.example.com/team/app/-/pipelines/7788',
      },
    })

    expect(mapped.pipelineId).toBe(7788)
    expect(mapped.reviewers).toEqual([
      { login: 'sam', name: 'Sam Park', verdict: 'changes_requested' },
      {
        login: 'mia',
        name: 'Mia Zhou',
        verdict: 'pending',
        avatarUrl: 'https://gitlab.example.com/uploads/mia.png',
      },
      { login: 'alex', name: 'Alex Wu', verdict: 'approved' },
    ])
  })
})
