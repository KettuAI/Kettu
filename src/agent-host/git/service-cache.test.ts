import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import type { Exec, ExecResult } from './exec'
import { createGitService } from './service'
import type { WatchFn } from './watch'

const OID_1 = '1'.repeat(40)
const OID_2 = '2'.repeat(40)
const REPO = '/mock/repo'
const GIT_DIR = '/mock/repo/.git'

function ok(stdout = ''): ExecResult {
  return { code: 0, stdout, stderr: '', failure: null, message: '' }
}

interface FakeWatchHarness {
  watch: WatchFn
  emit(filename: string | null): void
}

function createFakeWatch(): FakeWatchHarness {
  const listeners: Array<(event: string, filename: string | Buffer | null) => void> = []
  const watch: WatchFn = (_path, _options, listener) => {
    listeners.push(listener)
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
  return {
    watch,
    emit(filename) {
      for (const listener of listeners) listener('change', filename)
    },
  }
}

function createMockGitExec(opts: { delayMs?: number } = {}) {
  const calls: string[][] = []
  let headOid = OID_1
  let branch = 'feat/perf'
  let modified = false

  const exec: Exec = async (file, args) => {
    if (file !== 'git') return ok('')
    calls.push([...args])
    if (opts.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, opts.delayMs))
    }
    const cmd = args[0]
    if (cmd === 'rev-parse') {
      if (args.includes('--show-toplevel')) return ok(`${REPO}\n${GIT_DIR}\n${GIT_DIR}\n`)
      return ok(`${headOid}\n`)
    }
    if (cmd === 'status') {
      if (args.includes('--branch')) {
        const dirty = modified ? '1 .M N... 100644 100644 100644 0 0 a.ts\0' : ''
        return ok(
          `# branch.oid ${headOid}\0# branch.head ${branch}\0# branch.upstream origin/${branch}\0# branch.ab +1 -0\0${dirty}`,
        )
      }
      return ok(modified ? '1 .M N... 100644 100644 100644 0 0 a.ts\0' : '')
    }
    if (cmd === 'config') {
      return ok('remote.origin.url\ngit@github.com:acme/demo.git\0')
    }
    if (cmd === 'diff') {
      if (args.includes('--shortstat'))
        return ok(' 1 file changed, 3 insertions(+), 1 deletion(-)\n')
      return ok('3\t1\ta.ts\0')
    }
    if (cmd === 'for-each-ref') {
      if (args.some((a) => a.includes('refs/heads/main'))) {
        return ok(
          'refs/remotes/origin/HEAD\x00refs/remotes/origin/main\nrefs/remotes/origin/main\x00\n',
        )
      }
      if (args.includes('refs/heads/')) {
        return ok(`refs/heads/${branch}\x00${headOid}\x001700000000\x00${REPO}\x00\n`)
      }
      if (args.includes('refs/remotes/')) {
        return ok(`refs/remotes/origin/main\x00${OID_2}\x001700000000\x00\n`)
      }
      return ok(`refs/heads/${branch}\x00${headOid}\x00\x00\x00\n`)
    }
    if (cmd === 'symbolic-ref') {
      return ok(`refs/heads/${branch}\n`)
    }
    if (cmd === 'rev-list') {
      if (args.includes('--left-right')) return ok('0\t1\n')
      return ok(`${headOid}\n`)
    }
    if (cmd === 'log') {
      if (args.includes('--topo-order')) {
        return ok(
          `${headOid}\x00${OID_2}\x00Dev\x00dev@example.com\x001700000000\x00feat: perf\x1e`,
        )
      }
      if (args.some((a) => a.startsWith('HEAD..'))) {
        return ok(`${OID_2}\x00upstream commit\x001700000000\x00Dev\n`)
      }
      return ok(`${headOid}\x00feat: perf\x001700000000\n`)
    }
    if (cmd === 'show') {
      if (args.includes('-s')) {
        return ok(`${headOid}\x00${OID_2}\x00Dev\x00dev@example.com\x001700000000\x00feat: perf\n`)
      }
      if (args.includes('--name-status')) return ok('M\x00a.ts\x00')
      return ok('3\t1\ta.ts\x00')
    }
    if (cmd === 'cat-file') {
      if (args.includes('-s')) return ok('5\n')
      return ok('hello')
    }
    if (cmd === 'fetch') return ok('')
    return ok('')
  }

  return {
    exec,
    calls,
    count: (cmd: string) => calls.filter((c) => c[0] === cmd).length,
    setModified: (v: boolean) => {
      modified = v
    },
    setHeadOid: (oid: string) => {
      headOid = oid
    },
    setBranch: (name: string) => {
      branch = name
    },
  }
}

describe('GitService 双语义合并、双纪元 refs 缓存与只读 RPC 去重', () => {
  it('首次 retain -> goLive -> status 共享同一轮 inFlight，且 800ms 短窗口复用状态', async () => {
    const mock = createMockGitExec({ delayMs: 20 })
    const fakeWatch = createFakeWatch()
    let clock = 10_000
    const service = createGitService(
      { env: {}, log: () => {} },
      { exec: mock.exec, watch: fakeWatch.watch, debounceMs: 10, now: () => clock },
    )

    // 首次 retain 触发 goLive，紧随其后的 status() 应直接复用同一轮 inFlight（只执行 1 次 git status）。
    service.retain(REPO, 'port-1')
    const [s1, s2] = await Promise.all([service.status(REPO), service.status(REPO)])
    expect(s1.head.oid).toBe(OID_1)
    expect(s2.head.oid).toBe(OID_1)
    expect(mock.count('status')).toBe(1)

    // 等待 watcher 建立完成。
    await new Promise((resolve) => setTimeout(resolve, 10))

    // watcher 活跃且在 800ms 窗口内、双纪元未变时，再次调用 status() 直接复用缓存（0 次新子进程）。
    clock += 300
    const s3 = await service.status(REPO)
    expect(s3.head.oid).toBe(OID_1)
    expect(mock.count('status')).toBe(1)

    await service.dispose()
  })

  it('纯工作区变动时复用 refs 缓存跳过 4 个子进程，refs 变动后自动重新读取', async () => {
    const mock = createMockGitExec()
    const fakeWatch = createFakeWatch()
    let clock = 10_000
    const service = createGitService(
      { env: {}, log: () => {} },
      { exec: mock.exec, watch: fakeWatch.watch, debounceMs: 500, now: () => clock },
    )

    service.retain(REPO, 'port-1')
    await service.status(REPO)
    await new Promise((resolve) => setTimeout(resolve, 10))

    const forEachBefore = mock.count('for-each-ref')
    const revListBefore = mock.count('rev-list')
    const logBefore = mock.count('log')
    expect(forEachBefore).toBe(1)
    expect(revListBefore).toBe(2) // readBase + unpushed
    expect(logBefore).toBe(1)

    // 模拟纯工作区文件修改并越过 800ms 新鲜度窗口：只跑 status + shortstat，跳过 refs 4 子进程。
    mock.setModified(true)
    clock += 1_000
    const afterEdit = await service.status(REPO)
    expect(afterEdit.changes.unstaged).toBe(1)
    expect(mock.count('status')).toBe(2)
    expect(mock.count('for-each-ref')).toBe(forEachBefore)
    expect(mock.count('rev-list')).toBe(revListBefore)
    expect(mock.count('log')).toBe(logBefore)

    // 模拟 .git/HEAD 变更事件（onDirty 立即推进 refsEpoch），即使在防抖窗口内也立刻失效缓存并重读 refs。
    fakeWatch.emit('HEAD')
    mock.setHeadOid(OID_2)
    const afterRefChange = await service.status(REPO)
    expect(afterRefChange.head.oid).toBe(OID_2)
    expect(mock.count('for-each-ref')).toBe(forEachBefore + 1)
    expect(mock.count('rev-list')).toBe(revListBefore + 2)
    expect(mock.count('log')).toBe(logBefore + 1)

    await service.dispose()
  })

  it('对只读 RPC 进行 inFlight 去重、不可变 LRU 缓存、refsEpoch 缓存及 branches 复用 config', async () => {
    const mock = createMockGitExec({ delayMs: 15 })
    const fakeWatch = createFakeWatch()
    const clock = 20_000
    const service = createGitService(
      { env: {}, log: () => {} },
      { exec: mock.exec, watch: fakeWatch.watch, debounceMs: 500, now: () => clock },
    )

    service.retain(REPO, 'port-1')
    await service.status(REPO)
    await new Promise((resolve) => setTimeout(resolve, 10))

    // 1. commit(oid)：并发去重 + 40-hex 不可变 LRU 缓存。
    const showBefore = mock.count('show')
    const [c1, c2] = await Promise.all([service.commit(REPO, OID_1), service.commit(REPO, OID_1)])
    expect(c1.oid).toBe(OID_1)
    expect(c2.oid).toBe(OID_1)
    expect(mock.count('show')).toBe(showBefore + 3) // 1 次并发合并仅执行 3 条 git show
    // 再次读取同一 40-hex commit 直接命中 LRU（0 次子进程）。
    await service.commit(REPO, OID_1)
    expect(mock.count('show')).toBe(showBefore + 3)

    // 2. fileDiff：ref !== null 并发去重 + LRU 缓存。
    const catBefore = mock.count('cat-file')
    await Promise.all([
      service.fileDiff(REPO, 'a.ts', null, OID_1),
      service.fileDiff(REPO, 'a.ts', null, OID_1),
    ])
    const catAfterFirst = mock.count('cat-file')
    expect(catAfterFirst).toBeGreaterThan(catBefore)
    await service.fileDiff(REPO, 'a.ts', null, OID_1)
    expect(mock.count('cat-file')).toBe(catAfterFirst)

    // 3. changes()：并发去重 + 同 (seq, fingerprint) 窗口命中。
    const statusBeforeChanges = mock.count('status')
    await Promise.all([service.changes(REPO), service.changes(REPO)])
    expect(mock.count('status')).toBe(statusBeforeChanges + 1)
    await service.changes(REPO)
    expect(mock.count('status')).toBe(statusBeforeChanges + 1)

    // 4. branches()：并发去重 + 复用 cache.config（0 次额外 git config）+ 同 refsEpoch 命中缓存。
    const configBeforeBranches = mock.count('config')
    const symBeforeBranches = mock.count('symbolic-ref')
    const [b1, b2] = await Promise.all([service.branches(REPO), service.branches(REPO)])
    expect(b1.remotes).toHaveLength(1)
    expect(b2.remotes).toHaveLength(1)
    expect(mock.count('config')).toBe(configBeforeBranches)
    expect(mock.count('symbolic-ref')).toBe(symBeforeBranches + 1)
    await service.branches(REPO)
    expect(mock.count('symbolic-ref')).toBe(symBeforeBranches + 1)

    // 5. graph() 与 incoming()：并发去重 + 同 refsEpoch 缓存，refsEpoch 变化后失效。
    const logBeforeGraph = mock.count('log')
    await Promise.all([
      service.graph(REPO, { limit: 20, skip: 0 }),
      service.graph(REPO, { limit: 20, skip: 0 }),
    ])
    expect(mock.count('log')).toBe(logBeforeGraph + 1)
    await service.graph(REPO, { limit: 20, skip: 0 })
    expect(mock.count('log')).toBe(logBeforeGraph + 1)

    await Promise.all([service.incoming(REPO, 'base'), service.incoming(REPO, 'base')])
    expect(mock.count('log')).toBe(logBeforeGraph + 2)
    await service.incoming(REPO, 'base')
    expect(mock.count('log')).toBe(logBeforeGraph + 2)

    // 触发 refs 变更后，branches / graph / incoming 缓存全部失效并重新查询。
    const symBeforeInvalidation = mock.count('symbolic-ref')
    fakeWatch.emit('refs/heads/feat/perf')
    await service.branches(REPO)
    expect(mock.count('symbolic-ref')).toBe(symBeforeInvalidation + 1)
    await service.graph(REPO, { limit: 20, skip: 0 })
    expect(mock.count('log')).toBe(logBeforeGraph + 3)
    await service.incoming(REPO, 'base')
    expect(mock.count('log')).toBe(logBeforeGraph + 4)

    await service.dispose()
  })
})
