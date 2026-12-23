import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { matchesStepAllowedPath } from '@shared/workflow'
import { inspectWorkflowYaml } from '@shared/workflow-ast'
import { createExec } from '../git/exec'
import { isOutsideStepAllowedPaths } from '../routines/scope'
import {
  TaskEngine,
  type StepSendDelivery,
  type StepSendOptions,
  type TaskEngineDeps,
} from './engine'
import { parseWorkflow } from './format'
import { createTaskGit } from './git'
import { emptyWorkflowsFile, WorkflowLibrary } from './library'
import type { WorkflowAgent } from './picks'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'kettu-allowed-')))
  dirs.push(dir)
  return dir
}

const flow = (paths: string[], mode = 'auto') => `format: 2
name: Docs
steps:
  - id: docs
    name: Docs
    mode: ${mode}
    prompt: Update the docs.
    next: check
    options:
      allowed_paths: ${JSON.stringify(paths)}
  - id: check
    name: Check
    prompt: Check them.
    next: done
`

const AGENT: WorkflowAgent = {
  id: 'claude-code',
  name: 'Claude Code',
  harness: 'claude-code',
  disabled: false,
  missing: false,
  account: { kind: 'account', label: 'Plan' },
  apiKey: false,
  kettu: true,
  models: [{ value: 'opus', name: 'opus', note: null, efforts: [] }],
  efforts: null,
  limits: () => [],
  skills: new Set(),
  mcp: new Set(),
}

const done = { outcome: null, note: 'Did it.', artifactId: null }

async function harness(paths: string[], mode?: string) {
  const repo = tempDir()
  const config = path.join(tempDir(), 'empty.gitconfig')
  writeFileSync(config, '')
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: config,
  }
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim()
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true })
    writeFileSync(path.join(repo, file), text)
  }
  git('init', '-q', '-b', 'main')
  write('.gitignore', 'out/\n')
  write('docs/guide.md', 'guide\n')
  write('src/app.ts', 'app\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  // Left uncommitted before the task: not the step's change.
  write('src/draft.ts', 'draft\n')

  const data = emptyWorkflowsFile()
  const library = new WorkflowLibrary({
    dir: tempDir(),
    file: { load: async () => data, save: () => {}, flush: async () => {} },
    knownTools: () => ({ mcp: new Set(), skills: new Set() }),
    log: () => {},
  })
  await library.load()
  const entry = await library.add({ kind: 'file', name: 'docs.yaml', text: flow(paths, mode) })
  await library.approve(entry.id, entry.hash)

  const sent: string[] = []
  const delivery: { answer: StepSendDelivery; options?: StepSendOptions } = { answer: 'sent' }
  let sessions = 0
  const deps: TaskEngineDeps = {
    store: { put: async () => null, all: async () => [], remove: async () => null },
    library,
    sessions: {
      createStep: async (params) => {
        const id = `s${++sessions}`
        engine.sessionCreated(id, params.task)
        return { id } as SessionSummary
      },
      send: async (_sessionId, text, _due, options) => {
        sent.push(text)
        delivery.options = options
        return delivery.answer
      },
      cancel: async () => {},
      withdrawPending: () => {},
      delete: async () => {},
      has: () => true,
    },
    worktrees: null,
    titleTask: async () => null,
    git: createTaskGit(createExec(() => env).exec),
    documents: {
      written: async () => ({ ok: false, why: 'not_found' }),
      openComments: async () => [],
    },
    resolveProject: async (value) => value,
    agents: () => [AGENT],
    defaultStepAgent: () => ({ mode: 'session' }),
    optionsOf: () => ({}),
    pickOf: (agentId) => ({ agentId, model: 'opus', effort: null }),
    events: { changed: () => {}, removed: () => {}, attention: () => {} },
    log: () => {},
  }
  const engine = new TaskEngine(deps)
  await engine.load()
  const task = await engine.start({
    projectPath: repo,
    workflowId: entry.id,
    text: 'Update the docs',
    agentId: 'claude-code',
    options: {},
  })
  const round = () => engine.get(task.id).rounds.find((r) => r.stepId === 'docs')!
  await vi.waitFor(() => expect(round().state).toBe('working'), { timeout: 10_000 })
  const started = () => engine.get(task.id).rounds.some((r) => r.stepId === 'check')
  return { engine, task, repo, git, write, sent, delivery, round, started }
}

describe('files a step changed against its allowed_paths (#8098)', () => {
  it('goes on when every change is inside, leaving earlier and ignored files aside', async () => {
    const h = await harness(['docs/'])
    h.write('docs/guide.md', 'better guide\n')
    h.write('docs/new/page.md', 'page\n')
    h.write('out/build.js', 'built\n')
    const before = h.git('status', '--porcelain')

    const result = await h.engine.report('s1', done)
    expect(result.accepted).toBe(true)
    expect(result.checks).toContainEqual({ check: 'allowed_paths', ok: true, detail: null })
    expect(h.started()).toBe(true)
    // The comparison leaves the user's own index alone.
    expect(h.git('status', '--porcelain')).toBe(before)
    h.engine.close()
  })

  it('stops and names committed, uncommitted, deleted and already dirty files outside', async () => {
    const h = await harness(['docs/'])
    h.write('src/committed.ts', 'x\n')
    h.git('add', 'src/committed.ts')
    h.git('commit', '-q', '-m', 'step')
    h.write('docs/guide.md', 'better guide\n')
    h.write('src/draft.ts', 'other\n')
    rmSync(path.join(h.repo, 'src/app.ts'))

    const result = await h.engine.report('s1', done)
    expect(result).toMatchObject({ accepted: false, next: { kind: 'stuck' } })
    expect(h.round()).toMatchObject({
      state: 'stuck',
      stuck: {
        reason: 'paths_outside',
        detail: 'src/app.ts\nsrc/committed.ts\nsrc/draft.ts',
      },
    })
    expect(h.started()).toBe(false)
    // The agent cannot go on by itself.
    expect((await h.engine.report('s1', done)).next).toEqual({ kind: 'stop' })

    // Retry compares with the same start, so nothing slips through by trying again.
    await h.engine.retry(h.task.id, 'docs', null)
    await vi.waitFor(() => expect(h.sent.at(-1)).toContain('src/committed.ts'))
    expect((await h.engine.report('s1', done)).next).toEqual({ kind: 'stuck' })

    await h.engine.retry(h.task.id, 'docs', null)
    h.write('src/app.ts', 'app\n')
    h.write('src/draft.ts', 'draft\n')
    rmSync(path.join(h.repo, 'src/committed.ts'))
    expect((await h.engine.report('s1', done)).accepted).toBe(true)
    expect(h.started()).toBe(true)
    h.engine.close()
  })

  it('checks a step the user completes', async () => {
    const h = await harness(['docs/'], 'collab')
    h.write('src/app.ts', 'changed\n')
    await h.engine.completeStep(h.task.id, { stepId: 'docs' })
    expect(h.round().stuck).toEqual({ reason: 'paths_outside', detail: 'src/app.ts' })
    expect(h.started()).toBe(false)
    h.engine.close()
  })

  /** Sends the step back while its session is busy, so the next round waits in the queue. */
  async function queuedRound() {
    const h = await harness(['docs/'], 'review')
    await h.engine.report('s1', done)
    const first = h.engine.get(h.task.id).rounds.find((r) => r.stepId === 'docs')!
    h.delivery.answer = 'queued'
    await h.engine.review(h.task.id, first.id, false, 'Again')
    await vi.waitFor(() => expect(h.sent).toHaveLength(1), { timeout: 10_000 })
    const latest = () => h.engine.get(h.task.id).rounds.findLast((r) => r.stepId === 'docs')!
    await vi.waitFor(() => expect(latest().state).toBe('queued'), { timeout: 10_000 })
    return { ...h, latest }
  }

  it("leaves what the turn ahead of a queued round changed out of the round's files (#9114)", async () => {
    const h = await queuedRound()
    h.write('src/app.ts', 'changed by the turn ahead\n')
    h.delivery.options!.onDelivered!()
    await h.delivery.options!.beforeDelivery!()
    await vi.waitFor(() => expect(h.latest().state).toBe('working'))

    // What the round itself changes outside still counts, also after a retry.
    h.write('src/own.ts', 'own\n')
    expect((await h.engine.report('s1', done)).next).toEqual({ kind: 'stuck' })
    expect(h.latest().stuck).toEqual({ reason: 'paths_outside', detail: 'src/own.ts' })
    await h.engine.retry(h.task.id, 'docs', null)
    await vi.waitFor(() => expect(h.sent).toHaveLength(2), { timeout: 10_000 })
    expect((await h.engine.report('s1', done)).next).toEqual({ kind: 'stuck' })
    h.engine.close()
  })

  it('stops a queued round whose files cannot be recorded, before its prompt goes', async () => {
    const h = await queuedRound()
    writeFileSync(path.join(h.repo, '.git', 'index'), 'broken')
    h.delivery.options!.onDelivered!()
    await expect(h.delivery.options!.beforeDelivery!()).rejects.toThrow()
    expect(h.latest()).toMatchObject({ state: 'stuck', stuck: { reason: 'start_failed' } })
    h.engine.close()
  })

  it('applies a pattern to the changed files', async () => {
    const h = await harness(['src/**'])
    h.write('src/deep/er/file.ts', 'x\n')
    h.write('README.md', 'x\n')
    expect((await h.engine.report('s1', done)).accepted).toBe(false)
    expect(h.round().stuck?.detail).toBe('README.md')
    h.engine.close()
  })
})

describe('allowed_paths patterns (#8098)', () => {
  it.each([
    ['src/**', 'src/a/b.ts', true],
    ['src/**', 'srcs/a.ts', false],
    ['src/*', 'src/a.ts', true],
    ['src/*', 'src/a/b.ts', false],
    ['src/**/*.test.ts', 'src/a.test.ts', true],
    ['src/**/*.test.ts', 'src/a/b/c.test.ts', true],
    ['src/**/*.test.ts', 'src/a/b/c.ts', false],
    ['packages/*/docs', 'packages/a/docs/x.md', true],
    ['packages/*/docs', 'packages/a/src/x.md', false],
    ['v?.md', 'v1.md', true],
    ['docs', 'docs/a.md', true],
    ['docs', 'docs-old/a.md', false],
    ['app/[id]/', 'app/[id]/page.tsx', true],
    ['app/[id]/', 'app/i/page.tsx', false],
  ])('%s against %s', (entry, file, covered) => {
    expect(matchesStepAllowedPath(entry, file)).toBe(covered)
  })

  it('lets a file tool edit what a pattern covers', () => {
    const projectPath = tempDir()
    const outside = (file: string) =>
      isOutsideStepAllowedPaths({
        allowedPaths: ['src/**'],
        projectPath,
        toolKind: 'edit',
        locations: [{ path: path.join(projectPath, file) }],
        platform: 'linux',
      })
    expect(outside('src/a/b.ts')).toBe(false)
    expect(outside('docs/a.md')).toBe(true)
  })

  it('refuses pattern syntax it does not support', () => {
    expect(parseWorkflow(flow(['src/**', 'docs/*.md'])).problems).toEqual([])
    for (const bad of ['!src/a.ts', 'src/*.{ts,tsx}']) {
      const at = 'steps[0].options.allowed_paths[0]'
      expect(parseWorkflow(flow([bad])).problems.map((p) => p.at)).toContain(at)
      expect(inspectWorkflowYaml(flow([bad])).view!.problems.map((p) => p.at)).toContain(at)
    }
  })
})
