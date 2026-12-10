import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  emptyWorkflowsFile,
  migrateWorkflowsV1ToV2,
  parseWorkflowsFile,
  WorkflowLibrary,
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
