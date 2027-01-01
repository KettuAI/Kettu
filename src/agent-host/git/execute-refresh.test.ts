import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { tempFolder } from '../testing/temp'
import type { GitEventDraft } from './api'
import { canToolProduceGitEvent, commandCanProduceGitEvent } from './events'
import type { Exec, ExecResult } from './exec'
import { createGitService } from './service'
import {
  createRepoCache,
  FINGERPRINT_FILES,
  FINGERPRINT_STAT_CONCURRENCY,
  readStatus,
} from './status'
import type { WatchFn } from './watch'

const OID_1 = '1'.repeat(40)
const OID_2 = '2'.repeat(40)
const REPO = '/mock/repo'
const GIT_DIR = '/mock/repo/.git'
const PR_URL = 'https://github.com/KettuAI/Kettu/pull/5435'

function ok(stdout = ''): ExecResult {
  return { code: 0, stdout, stderr: '', failure: null, message: '' }
}

function createFakeWatch(): WatchFn {
  return () => {
    const emitter = new EventEmitter()
    return Object.assign(emitter, {
      close() {},
      ref() {
        return this
      },
      unref() {
        return this
      },
    }) as unknown as ReturnType<WatchFn>
  }
}

function createMockGitRepo(initial?: {
  branch?: string
  oid?: string
  ahead?: number
  subject?: string
  commitTimeSec?: number
}) {
  const calls: string[][] = []
  let branch = initial?.branch ?? 'main'
  let headOid = initial?.oid ?? OID_1
  let ahead = initial?.ahead ?? 0
  let dirty = false
  let subject = initial?.subject ?? 'chore: init'
  let commitTimeSec = initial?.commitTimeSec ?? 1_700_000_000

  const exec: Exec = async (file, args) => {
    if (file !== 'git') return ok('')
    calls.push([...args])
    const cmd = args[0]
    if (cmd === 'rev-parse') {
      if (args.includes('--show-toplevel')) return ok(`${REPO}\n${GIT_DIR}\n${GIT_DIR}\n`)
      return ok(`${headOid}\n`)
    }
    if (cmd === 'status') {
      const entry = dirty ? '1 .M N... 100644 100644 100644 0 0 a.ts\0' : ''
      return ok(
        `# branch.oid ${headOid}\0# branch.head ${branch}\0# branch.upstream origin/${branch}\0# branch.ab +${ahead} -0\0${entry}`,
      )
    }
    if (cmd === 'config') {
      return ok('remote.origin.url\ngit@github.com:KettuAI/Kettu.git\0')
    }
    if (cmd === 'diff') {
      return ok(dirty ? ' 1 file changed, 2 insertions(+)\n' : '')
    }
    if (cmd === 'for-each-ref') {
      return ok(
        'refs/remotes/origin/HEAD\x00refs/remotes/origin/main\nrefs/remotes/origin/main\x00\n',
      )
    }
    if (cmd === 'rev-list') {
      if (args.includes('--left-right')) return ok(`0\t${ahead}\n`)
      return ok(ahead > 0 ? `${headOid}\n` : '')
    }
    if (cmd === 'log') {
      return ok(`${headOid}\x00${subject}\x00${commitTimeSec}\n`)
    }
    return ok('')
  }

  return {
    exec,
    calls,
    statusCount: () => calls.filter((c) => c[0] === 'status').length,
    setDirty: (next: boolean) => {
      dirty = next
    },
    commit: (oid: string, nextSubject: string, timeSec: number) => {
      headOid = oid
      subject = nextSubject
      commitTimeSec = timeSec
      ahead += 1
    },
    push: () => {
      ahead = 0
    },
    switchBranch: (nextBranch: string) => {
      branch = nextBranch
    },
  }
}

describe('commandCanProduceGitEvent and canToolProduceGitEvent', () => {
  it.each([
    'ls -la',
    'rg "scheduleEditRefresh" src/agent-host/git',
    'cat src/agent-host/git/service.ts',
    "sed -n '1,50p' src/agent-host/git/status.ts",
    'head -n 40 README.md | tail -n 10',
    "find src -name '*.ts' | sort",
    'wc -l src/agent-host/git/*.ts',
    'touch scratch.txt && rm -f scratch.txt',
    'echo "hello" > out.txt',
    'git status --short',
    'git -C kettu status --porcelain=v2',
    'git --no-pager diff --stat HEAD',
    'git -c color.ui=false log -n 10 --oneline',
    'git show HEAD --stat',
    'git branch --show-current',
    'git branch -av',
    "git branch --list 'perf/*'",
    'git stash list',
    'git remote -v',
    'git config --get remote.origin.url',
    'git tag -l',
    'git rev-parse --show-toplevel',
    'git symbolic-ref --short HEAD',
    'gh pr view 5435',
    'gh pr checks 5435',
    'gh pr list --state open',
    'gh issue view 5435',
    'gh api repos/KettuAI/Kettu/pulls/5435',
    'glab mr view 42',
    'vitest run src/agent-host/git',
    'npx vitest run src/agent-host/git',
    'pnpm test',
    'pnpm test:changed',
    'pnpm lint',
    'pnpm typecheck',
    'pnpm format:check',
    'pnpm --filter @kettu/shared typecheck',
    'pnpm exec tsc --noEmit',
    'cargo test --workspace',
    'go test ./...',
    'python3 -c "import json; print(len(json.dumps({})))"',
    'python3 -m pytest tests/',
    'node -e "console.log(1 + 1)"',
    'node --test test/basic.test.mjs',
    "cd kettu && env CI=1 rg 'readFingerprint' src/ | head -n 20",
    "bash -lc 'ls -la && git status'",
    'command -v git',
    "cat <<'EOF'\ngit commit -m 'inside heredoc'\nEOF",
  ])('classifies non-git-event shell command as coalescable: %s', (command) => {
    expect(commandCanProduceGitEvent(command)).toBe(false)
  })

  it.each([
    '',
    '   ',
    'git commit -m "perf(git): throttle refreshes"',
    'git commit -m "--help"',
    'git -C kettu commit -m "fix"',
    'git push',
    'git push -u origin HEAD',
    'git switch -c perf/5435',
    'git checkout main',
    'git merge origin/dev',
    'git rebase origin/dev',
    'git cherry-pick abc1234',
    'git revert HEAD',
    'git reset --hard HEAD~1',
    'git pull --ff-only',
    'git fetch origin dev',
    'git stash push -m "wip"',
    'git stash pop',
    'git branch perf/new-branch',
    'git branch -D old-branch',
    'git tag v1.0.0',
    'git config user.name "Dev"',
    "git -c alias.st='!git commit -m x' st",
    'gh pr create --fill',
    'gh pr new --title "perf"',
    'gh pr merge 5435 --squash --delete-branch',
    'gh pr checkout 5435',
    'gh repo create --push',
    'glab mr create --fill',
    'cd kettu && git commit -m "fix"',
    'env GIT_AUTHOR_NAME=bot git commit -m "fix"',
    'timeout 30 git push origin HEAD',
    "bash -c 'cd /repo && gh pr create --fill'",
    'echo $(git commit -m "nested")',
    'echo `git push`',
    './scripts/release.sh',
    './test',
    'bash scripts/ship.sh',
    'python3 scripts/commit.py',
    "python3 -c \"import subprocess; subprocess.run(['git', 'commit', '-m', 'x'])\"",
    'node scripts/ship.mjs',
    "node -e \"require('child_process').execSync('git commit -m x')\"",
    'node -e "1" -r ./commit.js',
    'pnpm run release',
    'npm version patch',
    'make release',
    "find . -name '*.ts' -exec git add {} \\;",
    'echo "ref: refs/heads/other" > .git/HEAD',
    'rm -rf .git/refs/heads/main',
    'diff <(git commit -m x) b',
    'ls "unclosed quote',
    'echo $(unclosed',
  ])('keeps potential git/PR-mutating command on immediate path: %s', (command) => {
    expect(commandCanProduceGitEvent(command)).toBe(true)
  })

  it('handles tool kinds and fallback metadata in canToolProduceGitEvent', () => {
    expect(canToolProduceGitEvent({ toolKind: 'edit', status: 'completed' })).toBe(false)
    expect(canToolProduceGitEvent({ toolKind: 'delete', status: 'completed' })).toBe(false)
    expect(canToolProduceGitEvent({ toolKind: 'move', status: 'completed' })).toBe(false)
    expect(canToolProduceGitEvent({ toolKind: 'other', status: 'completed', title: 'tool' })).toBe(
      true,
    )
    expect(canToolProduceGitEvent({ toolKind: 'execute', status: 'completed' })).toBe(true)
    expect(
      canToolProduceGitEvent({
        toolKind: 'execute',
        status: 'failed',
        rawInput: 'rg "missing" src/',
      }),
    ).toBe(false)
    expect(
      canToolProduceGitEvent({
        toolKind: 'execute',
        status: 'failed',
        rawInput: 'git commit -m "fix" && git push',
      }),
    ).toBe(true)
    expect(
      canToolProduceGitEvent({
        toolKind: 'execute',
        status: 'completed',
        title: 'gh pr create --fill',
      }),
    ).toBe(true)
  })
})

describe('GitService execute refresh throttling and session event preservation', () => {
  it('skips redundant status refreshes for unwatched non-git execute bursts and turnEnded', async () => {
    const repo = createMockGitRepo()
    let clock = 1_700_000_000_000
    const service = createGitService(
      { env: {}, log: () => {} },
      { exec: repo.exec, editDebounceMs: 25, now: () => clock },
    )

    // Prime initial status without retaining (unwatched repo).
    await service.status(REPO)
    expect(repo.statusCount()).toBe(1)

    const commands = [
      'ls -la',
      'rg "readFingerprint" src/',
      'cat src/agent-host/git/status.ts',
      "sed -n '1,20p' package.json",
      'git status --short',
      'git diff --stat',
      'git log -n 5 --oneline',
      'python3 -c "print(1 + 2)"',
      'npx vitest run src/agent-host/git',
      'pnpm typecheck',
    ]

    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i]!
      service.toolCallStarted(REPO, 's1', `call-${i}`)
      repo.setDirty(i % 2 === 0)
      service.toolCallEnded(REPO, 's1', `call-${i}`, {
        toolKind: 'execute',
        status: 'completed',
        title: cmd,
        rawInput: cmd,
        output: 'ok',
      })
    }

    service.toolCallStarted(REPO, 's1', 'edit-1')
    service.toolCallEnded(REPO, 's1', 'edit-1', {
      toolKind: 'edit',
      status: 'completed',
      output: '',
    })

    // Unwatched turnEnded bumps worktreeEpoch and clears session calls without spawning git status.
    service.toolCallStarted(REPO, 's1', 'leaked-call')
    service.turnEnded(REPO, 's1')

    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(repo.statusCount()).toBe(1)

    // Subsequent explicit status() reads fresh dirty state.
    repo.setDirty(true)
    clock += 100
    const fresh = await service.status(REPO)
    expect(fresh.changes.unstaged).toBe(1)
    expect(repo.statusCount()).toBe(2)

    await service.dispose()
  })

  it('preserves commit, push, branch, and pull_request session events on unwatched repos', async () => {
    const repo = createMockGitRepo({ commitTimeSec: 1_700_000_000 })
    let clock = 1_700_000_100_000
    const service = createGitService(
      { env: {}, log: () => {} },
      { exec: repo.exec, editDebounceMs: 25, now: () => clock },
    )
    const received: { sessionId: string; events: GitEventDraft[] }[] = []
    service.onSessionEvents((sessionId, events) => received.push({ sessionId, events }))

    await service.status(REPO)

    // Interleaved non-git commands must not break attribution for subsequent git writes.
    service.toolCallStarted(REPO, 's1', 'c-rg')
    service.toolCallEnded(REPO, 's1', 'c-rg', {
      toolKind: 'execute',
      status: 'completed',
      rawInput: 'rg "foo" src/',
      output: '',
    })

    // 1. Real git commit wrapped in cd && ...
    service.toolCallStarted(REPO, 's1', 'c-commit')
    repo.commit(OID_2, 'perf(git): coalesce refreshes', 1_700_000_100)
    service.toolCallEnded(REPO, 's1', 'c-commit', {
      toolKind: 'execute',
      status: 'completed',
      rawInput: 'cd /mock/repo && git commit -m "perf(git): coalesce refreshes"',
      output: '[main 2222222] perf(git): coalesce refreshes',
    })
    await vi.waitFor(() => expect(received).toHaveLength(1))
    expect(received[0]).toEqual({
      sessionId: 's1',
      events: [
        {
          kind: 'git',
          event: 'commit',
          commits: [{ oid: OID_2, subject: 'perf(git): coalesce refreshes' }],
          more: 0,
        },
      ],
    })

    // 2. Real git push
    clock += 1_000
    service.toolCallStarted(REPO, 's1', 'c-push')
    repo.push()
    service.toolCallEnded(REPO, 's1', 'c-push', {
      toolKind: 'execute',
      status: 'completed',
      rawInput: 'git push origin main',
      output: '',
    })
    await vi.waitFor(() => expect(received).toHaveLength(2))
    expect(received[1]).toEqual({
      sessionId: 's1',
      events: [{ kind: 'git', event: 'push', upstream: 'origin/main', count: 1 }],
    })

    // 3. Real gh pr create via bash -c wrapper
    clock += 1_000
    service.toolCallStarted(REPO, 's1', 'c-pr')
    service.toolCallEnded(REPO, 's1', 'c-pr', {
      toolKind: 'execute',
      status: 'completed',
      rawInput: "bash -c 'cd /mock/repo && gh pr create --fill'",
      output: `${PR_URL}\n`,
    })
    await vi.waitFor(() => expect(received).toHaveLength(3))
    expect(received[2]).toEqual({
      sessionId: 's1',
      events: [{ kind: 'git', event: 'pull_request', url: PR_URL }],
    })

    // 4. Script-driven branch switch without git in command string
    clock += 1_000
    service.toolCallStarted(REPO, 's1', 'c-script')
    repo.switchBranch('perf/5435')
    service.toolCallEnded(REPO, 's1', 'c-script', {
      toolKind: 'execute',
      status: 'completed',
      rawInput: './scripts/switch-branch.sh',
      output: '',
    })
    await vi.waitFor(() => expect(received).toHaveLength(4))
    expect(received[3]).toEqual({
      sessionId: 's1',
      events: [{ kind: 'git', event: 'branch', branch: 'perf/5435' }],
    })

    await service.dispose()
  })

  it('coalesces bursts of ordinary execute calls on a live retained repo into one debounced refresh', async () => {
    const repo = createMockGitRepo()
    let clock = 1_700_000_000_000
    const service = createGitService(
      { env: {}, log: () => {} },
      { exec: repo.exec, watch: createFakeWatch(), editDebounceMs: 40, now: () => clock },
    )

    service.retain(REPO, 'port-1')
    await service.status(REPO)
    const baselineCount = repo.statusCount()

    // Burst of 20 ordinary execute commands should coalesce into a single debounced refresh.
    for (let i = 0; i < 20; i++) {
      service.toolCallStarted(REPO, 's1', `burst-${i}`)
      service.toolCallEnded(REPO, 's1', `burst-${i}`, {
        toolKind: 'execute',
        status: 'completed',
        rawInput: i % 2 === 0 ? 'rg "foo" src/' : 'ls -la',
        output: '',
      })
    }

    expect(repo.statusCount()).toBe(baselineCount)
    await vi.waitFor(() => expect(repo.statusCount()).toBe(baselineCount + 1))

    // Wait beyond another debounce window to verify no extra refreshes fire.
    await new Promise((resolve) => setTimeout(resolve, 70))
    expect(repo.statusCount()).toBe(baselineCount + 1)

    // An immediate git commit cancels any pending debounced refresh so only one refresh runs.
    service.toolCallStarted(REPO, 's1', 'pending-ls')
    service.toolCallEnded(REPO, 's1', 'pending-ls', {
      toolKind: 'execute',
      status: 'completed',
      rawInput: 'ls',
      output: '',
    })
    const beforeCommit = repo.statusCount()
    clock += 1_000
    service.toolCallStarted(REPO, 's1', 'commit-now')
    repo.commit(OID_2, 'feat: immediate', Math.floor(clock / 1000))
    service.toolCallEnded(REPO, 's1', 'commit-now', {
      toolKind: 'execute',
      status: 'completed',
      rawInput: 'git commit -m "feat: immediate"',
      output: '',
    })
    await vi.waitFor(() => expect(repo.statusCount()).toBe(beforeCommit + 1))
    await new Promise((resolve) => setTimeout(resolve, 70))
    expect(repo.statusCount()).toBe(beforeCommit + 1)

    // turnEnded on a live repo cancels pending debounce and triggers one immediate refresh.
    service.toolCallStarted(REPO, 's1', 'pending-edit')
    service.toolCallEnded(REPO, 's1', 'pending-edit', {
      toolKind: 'edit',
      status: 'completed',
      output: '',
    })
    const beforeTurnEnd = repo.statusCount()
    service.turnEnded(REPO, 's1')
    await vi.waitFor(() => expect(repo.statusCount()).toBe(beforeTurnEnd + 1))
    await new Promise((resolve) => setTimeout(resolve, 70))
    expect(repo.statusCount()).toBe(beforeTurnEnd + 1)

    await service.dispose()
  })
})

describe('readFingerprint bounded lstat concurrency', () => {
  it('bounds concurrent lstat calls and produces deterministic SHA-1 regardless of resolution order', async () => {
    const totalPaths = FINGERPRINT_FILES + 50
    const filePaths = Array.from(
      { length: totalPaths },
      (_, i) => `src/file-${String(i).padStart(4, '0')}.ts`,
    )
    const porcelainRecords = filePaths.map((p) => `1 .M N... 100644 100644 100644 0 0 ${p}`)
    const porcelain = `# branch.oid ${OID_1}\0# branch.head main\0${porcelainRecords.join('\0')}\0`

    const exec: Exec = async (_file, args) => {
      const cmd = args[0]
      if (cmd === 'rev-parse') return ok(`${REPO}\n${GIT_DIR}\n${GIT_DIR}\n`)
      if (cmd === 'status') return ok(porcelain)
      if (cmd === 'config') return ok('')
      if (cmd === 'diff') return ok(' 1050 files changed, 1050 insertions(+)\n')
      if (cmd === 'for-each-ref') return ok('')
      if (cmd === 'log') return ok(`${OID_1}\x00init\x001700000000\n`)
      return ok('')
    }

    let inFlight = 0
    let maxInFlight = 0
    let totalStatCalls = 0
    const statValue = (index: number): { size: number; mtimeMs: number } | null =>
      index % 17 === 0 ? null : { size: 100 + index, mtimeMs: 1_700_000_000_000 + index }

    const result = await readStatus({
      projectPath: REPO,
      exec,
      cache: createRepoCache(),
      now: () => 1_700_000_000_000,
      watcherAlive: true,
      lstat: async (fullPath) => {
        totalStatCalls += 1
        inFlight += 1
        if (inFlight > maxInFlight) maxInFlight = inFlight
        const match = /file-(\d+)\.ts$/.exec(fullPath)
        const index = match ? Number(match[1]) : 0
        // Vary resolution order to prove deterministic output ordering.
        const delayMs = (FINGERPRINT_STAT_CONCURRENCY - (index % FINGERPRINT_STAT_CONCURRENCY)) % 4
        await new Promise((resolve) => setTimeout(resolve, delayMs))
        inFlight -= 1
        const entry = statValue(index)
        if (!entry) throw new Error('ENOENT')
        return entry
      },
    })

    expect(totalStatCalls).toBe(FINGERPRINT_FILES)
    expect(maxInFlight).toBeLessThanOrEqual(FINGERPRINT_STAT_CONCURRENCY)
    expect(maxInFlight).toBeGreaterThan(1)

    // Verify exact SHA-1 compatibility with deterministic path order, including tail paths > FINGERPRINT_FILES.
    const expectedHash = createHash('sha1')
    for (const record of porcelainRecords) expectedHash.update(record).update('\0')
    filePaths.forEach((filePath, i) => {
      const entry = i < FINGERPRINT_FILES ? statValue(i) : undefined
      const statStr =
        i < FINGERPRINT_FILES ? (entry ? `${entry.size}:${entry.mtimeMs}` : 'missing') : ''
      expectedHash.update(filePath).update('\0').update(statStr).update('\0')
    })
    expect(result.fingerprint).toBe(expectedHash.digest('hex'))

    // Mutating a path beyond FINGERPRINT_FILES still changes the fingerprint.
    const mutatedPaths = [...filePaths]
    mutatedPaths[totalPaths - 1] = 'src/file-renamed-tail.ts'
    const mutatedRecords = mutatedPaths.map((p) => `1 .M N... 100644 100644 100644 0 0 ${p}`)
    const mutatedPorcelain = `# branch.oid ${OID_1}\0# branch.head main\0${mutatedRecords.join('\0')}\0`
    const mutatedResult = await readStatus({
      projectPath: REPO,
      exec: async (file, args, opts) =>
        args[0] === 'status' ? ok(mutatedPorcelain) : exec(file, args, opts),
      cache: createRepoCache(),
      now: () => 1_700_000_000_000,
      watcherAlive: true,
      lstat: async (fullPath) => {
        const match = /file-(\d+)\.ts$/.exec(fullPath)
        const index = match ? Number(match[1]) : 0
        const entry = statValue(index)
        if (!entry) throw new Error('ENOENT')
        return entry
      },
    })
    expect(mutatedResult.fingerprint).not.toBe(result.fingerprint)
  })
})

describe('GitService.status probe failure vs confirmed non-Git / unborn distinction (#6913)', () => {
  it('returns stale: false without error for confirmed non-Git and unborn repos', async () => {
    const nonGitExec: Exec = async () => ({
      code: 128,
      stdout: '',
      stderr: 'fatal: not a git repository (or any of the parent directories): .git\n',
      failure: null,
      message: '',
    })
    const nonGitService = createGitService({ env: {}, log: () => {} }, { exec: nonGitExec })
    const nonGit = await nonGitService.status('/mock/plain')
    expect(nonGit.repo).toBeNull()
    expect(nonGit.stale).toBe(false)
    expect(nonGit.error).toBeUndefined()
    await nonGitService.dispose()

    const unbornExec: Exec = async (_file, args) => {
      const cmd = args[0]
      if (cmd === 'rev-parse') return ok(`${REPO}\n${GIT_DIR}\n${GIT_DIR}\n`)
      if (cmd === 'status') return ok('# branch.oid (initial)\0# branch.head main\0')
      return ok('')
    }
    const unbornService = createGitService({ env: {}, log: () => {} }, { exec: unbornExec })
    const unborn = await unbornService.status(REPO)
    expect(unborn.repo).not.toBeNull()
    expect(unborn.head.oid).toBeNull()
    expect(unborn.head.branch).toBe('main')
    expect(unborn.push).toBeNull()
    expect(unborn.stale).toBe(false)
    expect(unborn.error).toBeUndefined()
    await unbornService.dispose()
  })

  it('asks Git about a folder without a repository again only once a .git is there', async () => {
    const root = await tempFolder('kettu-no-repo-')
    const folder = join(root, 'project', 'src')
    await mkdir(folder, { recursive: true })
    const gitDir = join(root, 'project', '.git')
    let asked = 0
    const exec: Exec = async (_file, args) => {
      if (args[0] === 'status') return ok('# branch.oid (initial)\0# branch.head main\0')
      if (args[0] !== 'rev-parse') return ok('')
      asked++
      return asked === 1
        ? { ...ok(), code: 128, stderr: 'fatal: not a git repository: .git\n' }
        : ok(`${join(root, 'project')}\n${gitDir}\n${gitDir}\n`)
    }
    const cache = createRepoCache()
    const read = () => readStatus({ projectPath: folder, exec, cache, now: () => 1 })
    expect((await read()).status.repo).toBeNull()
    expect((await read()).status.repo).toBeNull()
    expect(asked).toBe(1)
    await mkdir(gitDir)
    expect((await read()).status.repo?.root).toBe(join(root, 'project'))
    expect(asked).toBe(2)
  })

  it.each<{ label: string; failResult: ExecResult }>([
    {
      label: 'timeout',
      failResult: {
        code: null,
        stdout: '',
        stderr: '',
        failure: 'timeout',
        message: 'timed out',
      },
    },
    {
      label: 'permission error',
      failResult: {
        code: 128,
        stdout: '',
        stderr: 'fatal: cannot open .git/HEAD: Permission denied\n',
        failure: null,
        message: '',
      },
    },
    {
      label: 'index lock',
      failResult: {
        code: 128,
        stdout: '',
        stderr: "fatal: Unable to create '/mock/repo/.git/index.lock': File exists.\n",
        failure: null,
        message: '',
      },
    },
    {
      label: 'dubious ownership',
      failResult: {
        code: 128,
        stdout: '',
        stderr: "fatal: detected dubious ownership in repository at '/mock/repo'\n",
        failure: null,
        message: '',
      },
    },
  ])(
    'marks initial git status $label as stale with error and recovers on retry',
    async ({ failResult }) => {
      const repo = createMockGitRepo()
      let shouldFail = true
      const exec: Exec = async (file, args, opts) => {
        if (shouldFail && file === 'git' && (args[0] === 'rev-parse' || args[0] === 'status')) {
          return failResult
        }
        return repo.exec(file, args, opts)
      }
      const service = createGitService({ env: {}, log: () => {} }, { exec })

      const failed = await service.status(REPO)
      expect(failed.repo).toBeNull()
      expect(failed.stale).toBe(true)
      expect(failed.error).toBeTruthy()

      shouldFail = false
      const recovered = await service.status(REPO)
      expect(recovered.repo).not.toBeNull()
      expect(recovered.head.oid).toBe(OID_1)
      expect(recovered.stale).toBe(false)
      expect(recovered.error).toBeUndefined()

      await service.dispose()
    },
  )
})

describe('readStatus untracked folder expansion (#7096)', () => {
  it('expands untracked directories via ls-files so status.changes.untracked counts individual files', async () => {
    const porcelain = `# branch.oid ${OID_1}\0# branch.head main\0? new/\0`
    let lsFilesCalls = 0
    const exec: Exec = async (_file, args) => {
      const cmd = args[0]
      if (cmd === 'rev-parse') return ok(`${REPO}\n${GIT_DIR}\n${GIT_DIR}\n`)
      if (cmd === 'status') return ok(porcelain)
      if (cmd === 'ls-files') {
        lsFilesCalls += 1
        return ok('new/a.txt\0new/b.txt\0new/c.txt\0')
      }
      if (cmd === 'config') return ok('')
      if (cmd === 'for-each-ref') return ok('')
      if (cmd === 'log') return ok(`${OID_1}\x00init\x001700000000\n`)
      return ok('')
    }

    const result = await readStatus({
      projectPath: REPO,
      exec,
      cache: createRepoCache(),
      now: () => 1_700_000_000_000,
      watcherAlive: true,
      lstat: async () => ({ size: 10, mtimeMs: 1_000 }),
    })

    expect(lsFilesCalls).toBe(1)
    expect(result.status.changes.untracked).toBe(3)
    expect(result.status.changes.untrackedExact).toBe(true)
    expect(result.changedCount).toBe(3)
  })

  it('marks untrackedExact false when ls-files fails or encounters an untracked nested repo directory', async () => {
    const porcelain = `# branch.oid ${OID_1}\0# branch.head main\0? new/\0`
    const baseExec =
      (lsResult: ExecResult): Exec =>
      async (_file, args) => {
        const cmd = args[0]
        if (cmd === 'rev-parse') return ok(`${REPO}\n${GIT_DIR}\n${GIT_DIR}\n`)
        if (cmd === 'status') return ok(porcelain)
        if (cmd === 'ls-files') return lsResult
        if (cmd === 'config') return ok('')
        if (cmd === 'for-each-ref') return ok('')
        if (cmd === 'log') return ok(`${OID_1}\x00init\x001700000000\n`)
        return ok('')
      }

    const truncated = await readStatus({
      projectPath: REPO,
      exec: baseExec({
        code: null,
        stdout: '',
        stderr: '',
        failure: 'max-buffer',
        message: 'maxBuffer exceeded',
      }),
      cache: createRepoCache(),
      now: () => 1_700_000_000_000,
      watcherAlive: true,
      lstat: async () => ({ size: 10, mtimeMs: 1_000 }),
    })
    expect(truncated.status.changes.untracked).toBe(1)
    expect(truncated.status.changes.untrackedExact).toBe(false)

    const nestedRepo = await readStatus({
      projectPath: REPO,
      exec: baseExec(ok('nested/\0new/a.txt\0new/b.txt\0')),
      cache: createRepoCache(),
      now: () => 1_700_000_000_000,
      watcherAlive: true,
      lstat: async () => ({ size: 10, mtimeMs: 1_000 }),
    })
    expect(nestedRepo.status.changes.untracked).toBe(3)
    expect(nestedRepo.status.changes.untrackedExact).toBe(false)
  })

  const overflow: ExecResult = {
    code: null,
    stdout: '',
    stderr: '',
    failure: 'max-buffer',
    message: 'maxBuffer exceeded',
  }

  it('lists what overflowed again only after a while, or once it may fit', async () => {
    const root = await tempFolder('kettu-git-overflow-')
    await mkdir(join(root, 'big', 'inner'), { recursive: true })
    let entries = ['a.txt', 'big/inner/', 'other/']
    let listings = 0
    let listing = overflow
    let now = 1_700_000_000_000
    const exec: Exec = async (_file, args) => {
      if (args[0] === 'rev-parse') return ok(`${root}\n${root}/.git\n${root}/.git\n`)
      if (args[0] === 'status') {
        const untracked = entries.map((entry) => `? ${entry}\0`).join('')
        return ok(`# branch.oid ${OID_1}\0# branch.head main\0${untracked}`)
      }
      if (args[0] === 'ls-files') {
        listings += 1
        return listing
      }
      if (args[0] === 'log') return ok(`${OID_1}\x00init\x001700000000\n`)
      return ok('')
    }
    const cache = createRepoCache()
    const read = () =>
      readStatus({
        projectPath: root,
        exec,
        cache,
        now: () => now,
        watcherAlive: true,
        lstat: async () => ({ size: 10, mtimeMs: 1_000 }),
      })

    const tried = await read()
    expect(tried.status.changes).toMatchObject({ untracked: 3, untrackedExact: false })
    expect(await read()).toEqual(tried)
    entries.push('more/', 'b.txt')
    await read()
    expect(listings).toBe(1)

    now += 10 * 60_000
    await read()
    expect(listings).toBe(2)
    for (const ignoreFile of ['.gitignore', 'big/.gitignore', 'big/inner/.gitignore']) {
      const before = listings
      await writeFile(join(root, ignoreFile), '*.log\n')
      await read()
      await read()
      expect(listings, ignoreFile).toBe(before + 1)
    }
    entries = entries.filter((entry) => entry !== 'other/')
    await read()
    expect(listings).toBe(6)
    entries = entries.filter((entry) => entry !== 'a.txt')
    listing = ok('b.txt\0big/inner/c.txt\0more/d.txt\0')
    expect((await read()).status.changes).toMatchObject({ untracked: 3, untrackedExact: true })
    await read()
    expect(listings).toBe(8)
  })

  it('lists what overflowed again when the user fetches', async () => {
    const repo = createMockGitRepo()
    let listings = 0
    const exec: Exec = async (file, args, options) => {
      if (args[0] === 'status') return ok(`# branch.oid ${OID_1}\0# branch.head main\0? new/\0`)
      if (args[0] !== 'ls-files') return repo.exec(file, args, options)
      listings += 1
      return overflow
    }
    const service = createGitService({ env: {}, log: () => {} }, { exec, watch: createFakeWatch() })
    await service.status(REPO)
    expect(listings).toBe(1)
    await service.fetch(REPO)
    expect(listings).toBe(2)
    await service.dispose()
  })

  it('keeps root-level untracked files exact without invoking ls-files', async () => {
    const porcelain = `# branch.oid ${OID_1}\0# branch.head main\0? a.txt\0? b.txt\0? c.txt\0`
    let lsFilesCalls = 0
    const exec: Exec = async (_file, args) => {
      const cmd = args[0]
      if (cmd === 'rev-parse') return ok(`${REPO}\n${GIT_DIR}\n${GIT_DIR}\n`)
      if (cmd === 'status') return ok(porcelain)
      if (cmd === 'ls-files') {
        lsFilesCalls += 1
        return ok('')
      }
      if (cmd === 'config') return ok('')
      if (cmd === 'for-each-ref') return ok('')
      if (cmd === 'log') return ok(`${OID_1}\x00init\x001700000000\n`)
      return ok('')
    }

    const result = await readStatus({
      projectPath: REPO,
      exec,
      cache: createRepoCache(),
      now: () => 1_700_000_000_000,
      watcherAlive: true,
      lstat: async () => ({ size: 10, mtimeMs: 1_000 }),
    })

    expect(lsFilesCalls).toBe(0)
    expect(result.status.changes.untracked).toBe(3)
    expect(result.status.changes.untrackedExact).toBe(true)
    expect(result.changedCount).toBe(3)
  })

  it('reports a file with staged and unstaged changes once in changes.changed (#9012)', async () => {
    const porcelain =
      `# branch.oid ${OID_1}\0# branch.head main\0` +
      `1 MM N... 100644 100644 100644 ${OID_1} ${OID_1} a.txt\0? b.txt\0`
    const exec: Exec = async (_file, args) => {
      if (args[0] === 'rev-parse') return ok(`${REPO}\n${GIT_DIR}\n${GIT_DIR}\n`)
      if (args[0] === 'status') return ok(porcelain)
      if (args[0] === 'log') return ok(`${OID_1}\x00init\x001700000000\n`)
      return ok('')
    }

    const { status } = await readStatus({
      projectPath: REPO,
      exec,
      cache: createRepoCache(),
      now: () => 1_700_000_000_000,
      watcherAlive: true,
      lstat: async () => ({ size: 10, mtimeMs: 1_000 }),
    })

    expect(status.changes).toMatchObject({ staged: 1, unstaged: 1, untracked: 1, changed: 2 })
  })
})
