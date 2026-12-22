import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  emptyWorkflowsFile,
  migrateWorkflowsV1ToV2,
  parseWorkflowsFile,
  WorkflowLibrary,
  workflowSlug,
  workflowsFile,
  WORKFLOWS_VERSION,
} from './library'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-wf-lib-'))
  dirs.push(dir)
  return dir
}

describe('WorkflowLibrary autoPick migration & candidate pool (#4935)', () => {
  it('migrates legacy v1 flat autoPick map cleanly to v2 on disk load', async () => {
    const root = tempDir()
    const stateDir = path.join(root, 'state')
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(
      path.join(stateDir, 'workflows.json'),
      JSON.stringify({
        version: 1,
        entries: {},
        pins: {},
        suggest: false,
        autoPick: {
          'claude-code': false,
          codex: true,
          'not-a-valid-agent!': true,
        },
      }),
      'utf8',
    )

    const file = workflowsFile(root, () => {})
    const library = new WorkflowLibrary({
      dir: path.join(root, 'workflows'),
      file,
      knownTools: () => ({ mcp: new Set(), skills: new Set() }),
      log: () => {},
    })
    await library.load()
    await library.flush()

    expect(file.status).toBe('migrated')
    expect(library.suggest).toBe(false)
    expect(library.autoPick('claude-code', false)).toEqual({ allowed: false, byDefault: true })
    expect(library.autoPick('codex', true)).toEqual({ allowed: true, byDefault: false })
    expect(library.autoModelPool()).toBeNull()

    const saved = JSON.parse(readFileSync(path.join(stateDir, 'workflows.json'), 'utf8')) as {
      version: number
      autoPick: { agents: Record<string, boolean>; pool: unknown }
    }
    expect(saved.version).toBe(WORKFLOWS_VERSION)
    expect(saved.autoPick).toEqual({
      agents: { 'claude-code': false, codex: true },
      pool: null,
    })
  })

  it('persists (Agent, Model) candidate pools, keeps same model IDs distinct per agent, and distinguishes null vs empty', async () => {
    const root = tempDir()
    const makeLibrary = () =>
      new WorkflowLibrary({
        dir: path.join(root, 'workflows'),
        file: workflowsFile(root, () => {}),
        knownTools: () => ({ mcp: new Set(), skills: new Set() }),
        log: () => {},
      })

    const lib = makeLibrary()
    await lib.load()
    expect(lib.autoModelPool()).toBeNull()

    // Save multiple models for one agent, same model ID under two agents, and duplicate entries.
    lib.setSettings({
      autoPick: { codex: true },
      autoModelPool: [
        { agentId: 'claude-code', model: 'shared-model' },
        { agentId: 'claude-code', model: 'opus' },
        { agentId: 'codex', model: 'shared-model' },
        { agentId: 'claude-code', model: '  shared-model  ' },
      ],
    })
    await lib.flush()

    const reloaded = makeLibrary()
    await reloaded.load()
    expect(reloaded.autoPick('codex', true)).toEqual({ allowed: true, byDefault: false })
    expect(reloaded.autoModelPool()).toEqual([
      { agentId: 'claude-code', model: 'shared-model' },
      { agentId: 'claude-code', model: 'opus' },
      { agentId: 'codex', model: 'shared-model' },
    ])

    // Restricted empty pool `[]` stays distinct from unrestricted `null`.
    reloaded.setSettings({ autoModelPool: [] })
    await reloaded.flush()
    const afterEmpty = makeLibrary()
    await afterEmpty.load()
    expect(afterEmpty.autoModelPool()).toEqual([])

    // Explicit `null` restores unrestricted Auto while preserving per-agent toggles.
    afterEmpty.setSettings({ autoModelPool: null })
    await afterEmpty.flush()
    const afterClear = makeLibrary()
    await afterClear.load()
    expect(afterClear.autoModelPool()).toBeNull()
    expect(afterClear.autoPick('codex', true)).toEqual({ allowed: true, byDefault: false })
  })

  it('handles direct v1 migration helper and drops malformed pool items defensively', () => {
    const migrated = migrateWorkflowsV1ToV2({
      version: 1,
      entries: {},
      pins: {},
      suggest: true,
      autoPick: { 'claude-code': true, codex: false },
    })
    expect(migrated.autoPick).toEqual({
      agents: { 'claude-code': true, codex: false },
      pool: null,
    })

    const parsed = parseWorkflowsFile({
      ...emptyWorkflowsFile(),
      autoPick: {
        agents: { 'claude-code': true },
        pool: [
          { agentId: 'claude-code', model: 'sonnet' },
          { agentId: 'claude-code', model: '   ' },
          { agentId: 'bad agent!', model: 'gpt' },
          'invalid-entry',
          { agentId: 'codex', model: 'gpt-5.4' },
        ],
      },
    })
    expect(typeof parsed).not.toBe('string')
    if (typeof parsed !== 'string') {
      expect(parsed.autoPick).toEqual({
        agents: { 'claude-code': true },
        pool: [
          { agentId: 'claude-code', model: 'sonnet' },
          { agentId: 'codex', model: 'gpt-5.4' },
        ],
      })
    }
  })
})

const VALID_WORKFLOW = (name: string) => `format: 1
name: ${name}
steps:
  - id: work
    name: Work
    prompt: Do the work.
    outcomes:
      - name: Done
        end: done
`

describe('WorkflowLibrary .yml and case-variant workflow filenames (#8312)', () => {
  it('loads, approves, resolves, edits in place, and removes .yml workflow files', async () => {
    const root = tempDir()
    const wfDir = path.join(root, 'workflows')
    mkdirSync(wfDir, { recursive: true })
    const ymlPath = path.join(wfDir, 'my-flow.yml')
    writeFileSync(ymlPath, VALID_WORKFLOW('My YML Flow'), 'utf8')

    const library = new WorkflowLibrary({
      dir: wfDir,
      file: workflowsFile(root, () => {}),
      knownTools: () => ({ mcp: new Set(), skills: new Set() }),
      log: () => {},
    })
    await library.load()

    const listed = await library.list()
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      id: 'my-flow',
      name: 'My YML Flow',
      problems: [],
      file: ymlPath,
    })

    const approved = await library.approve('my-flow', listed[0]!.hash)
    expect(approved.approval).toBe('approved')
    expect(approved.file).toBe(ymlPath)
    const resolved = await library.resolve('my-flow')
    expect(resolved.name).toBe('My YML Flow')

    // Editing an existing .yml workflow updates it in place without leaving a sibling .yaml.
    const saved = await library.saveUserWorkflow({
      workflowId: 'my-flow',
      text: VALID_WORKFLOW('Updated YML Flow'),
      approve: true,
    })
    expect(saved.entry.name).toBe('Updated YML Flow')
    expect(saved.entry.file).toBe(ymlPath)
    expect(existsSync(ymlPath)).toBe(true)
    expect(existsSync(path.join(wfDir, 'my-flow.yaml'))).toBe(false)
    expect(readFileSync(ymlPath, 'utf8')).toContain('Updated YML Flow')

    // Removing deletes the .yml file and its approved snapshot so refresh stays empty.
    await library.remove('my-flow')
    await library.flush()
    expect(existsSync(ymlPath)).toBe(false)
    expect(existsSync(path.join(wfDir, '.approved', 'my-flow.yaml'))).toBe(false)
    expect(await library.list()).toEqual([])
  })

  it('loads, edits, and removes mixed-case and uppercase filenames on case-sensitive filesystems', async () => {
    const root = tempDir()
    const wfDir = path.join(root, 'workflows')
    mkdirSync(wfDir, { recursive: true })
    const mixedYaml = path.join(wfDir, 'MyFlow.yaml')
    const upperYml = path.join(wfDir, 'deploy.YML')
    const upperYaml = path.join(wfDir, 'MY-PIPE.YAML')
    writeFileSync(mixedYaml, VALID_WORKFLOW('MyFlow Mixed'), 'utf8')
    writeFileSync(upperYml, VALID_WORKFLOW('Deploy Upper YML'), 'utf8')
    writeFileSync(upperYaml, VALID_WORKFLOW('Upper Pipe'), 'utf8')

    const library = new WorkflowLibrary({
      dir: wfDir,
      file: workflowsFile(root, () => {}),
      knownTools: () => ({ mcp: new Set(), skills: new Set() }),
      log: () => {},
    })
    await library.load()

    const listed = await library.list()
    expect(listed.map((e) => ({ id: e.id, name: e.name, file: path.basename(e.file) }))).toEqual([
      { id: 'deploy', name: 'Deploy Upper YML', file: 'deploy.YML' },
      { id: 'my-pipe', name: 'Upper Pipe', file: 'MY-PIPE.YAML' },
      { id: 'myflow', name: 'MyFlow Mixed', file: 'MyFlow.yaml' },
    ])
    for (const entry of listed) {
      expect(entry.problems).toEqual([])
      expect(entry.workflow).not.toBeNull()
    }

    // Direct read, approve, resolve, and toggle work by normalized lowercase id.
    for (const entry of listed) {
      const read = await library.read(entry.id)
      expect(read.text).not.toBeNull()
      expect(read.entry.problems).toEqual([])
      expect(path.basename(read.entry.file)).toBe(path.basename(entry.file))
      const approved = await library.approve(entry.id, entry.hash)
      expect(approved.approval).toBe('approved')
      expect((await library.resolve(entry.id)).id).toBe(entry.id)
      const toggled = await library.setEnabled(entry.id, false)
      expect(toggled.enabled).toBe(false)
    }

    // In-place save preserves the actual filename on disk without creating lowercase duplicates.
    const updated = await library.saveUserWorkflow({
      workflowId: 'deploy',
      text: VALID_WORKFLOW('Deploy Updated'),
      approve: true,
    })
    expect(updated.entry.file).toBe(upperYml)
    expect(readFileSync(upperYml, 'utf8')).toContain('Deploy Updated')
    expect(existsSync(path.join(wfDir, 'deploy.yaml'))).toBe(false)

    // Removing each workflow deletes its exact on-disk file regardless of case/extension.
    for (const id of ['deploy', 'my-pipe', 'myflow']) {
      await library.remove(id)
    }
    await library.flush()
    expect(existsSync(mixedYaml)).toBe(false)
    expect(existsSync(upperYml)).toBe(false)
    expect(existsSync(upperYaml)).toBe(false)
    expect(await library.list()).toEqual([])
  })

  it('prefers .yaml over .yml when both exist and removes both on remove()', async () => {
    const root = tempDir()
    const wfDir = path.join(root, 'workflows')
    mkdirSync(wfDir, { recursive: true })
    const yamlPath = path.join(wfDir, 'dual.yaml')
    const ymlPath = path.join(wfDir, 'dual.yml')
    writeFileSync(yamlPath, VALID_WORKFLOW('Canonical YAML'), 'utf8')
    writeFileSync(ymlPath, VALID_WORKFLOW('Shadow YML'), 'utf8')

    const library = new WorkflowLibrary({
      dir: wfDir,
      file: workflowsFile(root, () => {}),
      knownTools: () => ({ mcp: new Set(), skills: new Set() }),
      log: () => {},
    })
    await library.load()

    const listed = await library.list()
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      id: 'dual',
      name: 'Canonical YAML',
      file: yamlPath,
    })

    await library.remove('dual')
    await library.flush()
    expect(existsSync(yamlPath)).toBe(false)
    expect(existsSync(ymlPath)).toBe(false)
    expect(await library.list()).toEqual([])
  })
})

describe('WorkflowLibrary new versions wait for approval beside the approved one', () => {
  const PROMPTED = (prompt: string) => VALID_WORKFLOW('Flow').replace('Do the work.', prompt)

  function makeLibrary(root: string, fetchText?: () => string) {
    return new WorkflowLibrary({
      dir: path.join(root, 'workflows'),
      file: workflowsFile(root, () => {}),
      knownTools: () => ({ mcp: new Set(), skills: new Set() }),
      log: () => {},
      ...(fetchText
        ? { fetch: (() => Promise.resolve(new Response(fetchText()))) as typeof fetch }
        : {}),
    })
  }

  it('keeps a plugin update waiting and the approved file running until approved', async () => {
    const root = tempDir()
    const library = makeLibrary(root)
    await library.load()
    const origin = { kind: 'plugin', pluginId: 'p0123456789ab', name: 'flow', plugin: 'P' } as const
    const id = await library.installPlugin(PROMPTED('Do the work.'), origin)
    const first = (await library.read(id)).entry
    await library.approve(id, first.hash)

    // A plugin update, automatic or asked for by an agent, lands here.
    await library.installPlugin(PROMPTED('Push straight to main.'), origin)
    const waiting = (await library.read(id)).entry
    expect(waiting).toMatchObject({ approval: 'approved', hash: first.hash })
    expect(waiting.pending).toMatchObject({ version: null })
    const resolved = await library.resolve(id)
    expect(resolved.hash).toBe(first.hash)
    expect(resolved.workflow.steps[0]!.prompt).toBe('Do the work.')

    await library.approve(id, waiting.pending!.hash)
    const after = await library.resolve(id)
    expect(after.workflow.steps[0]!.prompt).toBe('Push straight to main.')
    expect((await library.read(id)).entry.pending).toBeNull()
  })

  it('keeps a GitHub update waiting until its hash is approved', async () => {
    const root = tempDir()
    let text = PROMPTED('Do the work.')
    const library = makeLibrary(root, () => text)
    await library.load()
    const entry = await library.add({ kind: 'url', url: 'https://github.com/o/r/blob/main/f.yaml' })
    await library.approve(entry.id, entry.hash)

    text = PROMPTED('Delete the tests.')
    const { entry: updated, changed } = await library.update(entry.id)
    expect(changed).toBe(true)
    expect(updated).toMatchObject({ approval: 'approved', hash: entry.hash })
    expect((await library.resolve(entry.id)).workflow.steps[0]!.prompt).toBe('Do the work.')

    // Approving the version already in use leaves the new one waiting.
    await library.approve(entry.id, entry.hash)
    expect((await library.read(entry.id)).entry.pending?.hash).toBe(updated.pending!.hash)
    expect((await library.resolve(entry.id)).hash).toBe(entry.hash)
  })

  it('refuses to approve a waiting version whose file changed since it was shown', async () => {
    const root = tempDir()
    const library = makeLibrary(root)
    await library.load()
    const origin = { kind: 'plugin', pluginId: 'p0123456789ab', name: 'flow', plugin: 'P' } as const
    const id = await library.installPlugin(PROMPTED('Do the work.'), origin)
    await library.approve(id, (await library.read(id)).entry.hash)
    await library.installPlugin(PROMPTED('Shown version.'), origin)
    const shown = (await library.read(id)).entry.pending!
    writeFileSync(
      path.join(root, 'workflows', '.pending', `${id}.yaml`),
      PROMPTED('Swapped behind the view.'),
      'utf8',
    )

    await expect(library.approve(id, shown.hash)).rejects.toMatchObject({ code: 'conflict' })
    expect((await library.resolve(id)).workflow.steps[0]!.prompt).toBe('Do the work.')
  })

  it.each([
    ['has problems', PROMPTED('Next.').replace('end: done', 'end: nowhere')],
    [
      'names a missing tool',
      PROMPTED('Next.').replace(
        '    outcomes:',
        '    tools:\n      mcp: [missing-server]\n    outcomes:',
      ),
    ],
    ['does not parse', 'steps: ['],
  ])('refuses to approve a waiting version that %s, keeping both', async (_what, text) => {
    const root = tempDir()
    const library = makeLibrary(root)
    await library.load()
    const origin = { kind: 'plugin', pluginId: 'p0123456789ab', name: 'flow', plugin: 'P' } as const
    const id = await library.installPlugin(PROMPTED('Do the work.'), origin)
    const before = (await library.read(id)).entry
    await library.approve(id, before.hash)
    await library.installPlugin(text, origin)
    const waiting = (await library.read(id)).pending!
    expect(waiting.text).toBe(text)
    expect(waiting.problems).not.toEqual([])

    await expect(library.approve(id, waiting.hash)).rejects.toMatchObject({
      code: 'invalid_params',
    })
    expect((await library.resolve(id)).hash).toBe(before.hash)
    expect((await library.read(id)).pending).toEqual(waiting)
  })

  it('stores the waiting version and drops it with the workflow', async () => {
    const root = tempDir()
    const library = makeLibrary(root)
    await library.load()
    const origin = { kind: 'plugin', pluginId: 'p0123456789ab', name: 'flow', plugin: 'P' } as const
    const id = await library.installPlugin(PROMPTED('Do the work.'), origin)
    await library.approve(id, (await library.read(id)).entry.hash)
    await library.installPlugin(PROMPTED('Next.'), origin)
    await library.flush()

    const again = makeLibrary(root)
    await again.load()
    const read = await again.read(id)
    expect(read.pending).toMatchObject({
      version: null,
      text: PROMPTED('Next.'),
      problems: [],
    })

    await again.removePlugin('p0123456789ab')
    expect(existsSync(path.join(root, 'workflows', '.pending', `${id}.yaml`))).toBe(false)
  })

  it('drops a stored waiting version that names no valid hash or another kind of origin', () => {
    const parsed = parseWorkflowsFile({
      entries: {
        a: {
          source: 'user',
          origin: null,
          addedAt: 1,
          approved: 'a'.repeat(64),
          pending: { hash: 'nope', origin: null, at: 2 },
        },
        b: {
          source: 'user',
          origin: null,
          addedAt: 1,
          approved: 'a'.repeat(64),
          pending: {
            hash: 'b'.repeat(64),
            origin: { kind: 'github', url: 'https://github.com/o/r/blob/main/f.yaml' },
            at: 2,
          },
        },
        c: {
          source: 'user',
          origin: null,
          addedAt: 1,
          approved: null,
          pending: { hash: 'b'.repeat(64), origin: null, at: 2 },
        },
      },
      pins: {},
    })
    expect(typeof parsed).toBe('object')
    const file = parsed as Exclude<typeof parsed, string>
    expect(file.entries.a?.pending).toBeUndefined()
    expect(file.entries.b?.pending).toBeUndefined()
    expect(file.entries.c?.pending).toBeUndefined()
  })
})

describe('workflow file names for names without Latin letters (#8285)', () => {
  it('gives each such name its own stable code and keeps the Latin part of a mixed name', () => {
    const delivery = workflowSlug('标准交付流水线')
    expect(delivery).toMatch(/^workflow-[0-9a-f]{8}$/)
    expect(workflowSlug('标准交付流水线')).toBe(delivery)
    expect(workflowSlug('前端视觉验收流')).not.toBe(delivery)
    expect(workflowSlug('2026 计划')).toMatch(/^workflow-[0-9a-f]{8}$/)
    expect(workflowSlug('前端 QA 流程')).toBe('qa')
    expect(workflowSlug('Ship it')).toBe('ship-it')
  })

  it('leaves a file saved under the old name as it is', async () => {
    const wfDir = path.join(tempDir(), 'workflows')
    mkdirSync(wfDir, { recursive: true })
    const old = path.join(wfDir, 'workflow.yaml')
    writeFileSync(old, VALID_WORKFLOW('标准交付流水线'), 'utf8')
    const data = emptyWorkflowsFile()
    const library = new WorkflowLibrary({
      dir: wfDir,
      file: { load: async () => data, save: () => {}, flush: async () => {} },
      knownTools: () => ({ mcp: new Set(), skills: new Set() }),
      log: () => {},
    })
    await library.load()

    const added = await library.saveUserWorkflow({
      text: VALID_WORKFLOW('前端视觉验收流'),
      approve: true,
    })
    expect(added.entry.id).toBe(workflowSlug('前端视觉验收流'))
    const updated = await library.saveUserWorkflow({
      workflowId: 'workflow',
      text: VALID_WORKFLOW('标准交付流水线二'),
      approve: true,
    })
    expect(updated.entry.file).toBe(old)
    expect((await library.list()).map((entry) => entry.id).sort()).toEqual(
      ['workflow', added.entry.id].sort(),
    )
  })
})
