import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ApprovedWorkflowNotice } from '@shared/thread'
import { approveForAgent, saveForAgent } from './agent-approval'
import { WorkflowLibrary, workflowsFile } from './library'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const FLOW = (prompt: string) => `format: 1
name: Flow
steps:
  - id: work
    name: Work
    prompt: ${prompt}
    outcomes:
      - name: Done
        end: done
`

const NEEDS_TOOL = FLOW('Look it up.').replace(
  '    outcomes:',
  '    tools:\n      mcp: [missing-server]\n    outcomes:',
)

const ORIGIN = { kind: 'plugin', pluginId: 'p0123456789ab', name: 'flow', plugin: 'P' } as const

async function setUp() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'kettu-wf-agent-'))
  dirs.push(root)
  const library = new WorkflowLibrary({
    dir: path.join(root, 'workflows'),
    file: workflowsFile(root, () => {}),
    knownTools: () => ({ mcp: new Set(), skills: new Set() }),
    log: () => {},
  })
  await library.load()
  const recorded: { sessionId: string; approved: ApprovedWorkflowNotice }[] = []
  const deps = {
    library,
    record: (sessionId: string, approved: ApprovedWorkflowNotice) =>
      recorded.push({ sessionId, approved }),
  }
  return { library, deps, recorded }
}

describe('workflows an agent brought in', () => {
  it('approves a new workflow and a waiting version in a Full access session, and records each', async () => {
    const { library, deps, recorded } = await setUp()
    const id = await library.installPlugin(FLOW('Do the work.'), ORIGIN)

    const { approved: first } = await approveForAgent(
      deps,
      { sessionId: 's1', direct: true },
      (e) => e.id === id,
      { version: '1.0.0' },
    )
    expect(first).toHaveLength(1)
    expect((await library.resolve(id)).workflow.steps[0]!.prompt).toBe('Do the work.')

    await library.installPlugin(FLOW('Push to main.'), ORIGIN)
    const waiting = (await library.read(id)).entry.pending!
    await approveForAgent(deps, { sessionId: 's1', direct: true }, (e) => e.id === id, {
      version: '1.1.0',
    })

    const resolved = await library.resolve(id)
    expect(resolved.workflow.steps[0]!.prompt).toBe('Push to main.')
    expect(resolved.hash).toBe(waiting.hash)
    expect(recorded).toEqual([
      { sessionId: 's1', approved: { id, name: 'Flow', version: '1.0.0', hash: first[0]!.hash } },
      { sessionId: 's1', approved: { id, name: 'Flow', version: '1.1.0', hash: waiting.hash } },
    ])
  })

  it('leaves them at the approval gate outside Full access', async () => {
    const { library, deps, recorded } = await setUp()
    const id = await library.installPlugin(FLOW('Do the work.'), ORIGIN)

    expect(
      await approveForAgent(deps, { sessionId: 's1', direct: false }, (e) => e.id === id),
    ).toEqual({ approved: [], held: [] })
    await expect(library.resolve(id)).rejects.toMatchObject({ code: 'restricted' })

    await library.approve(id, (await library.read(id)).entry.hash)
    await library.installPlugin(FLOW('Push to main.'), ORIGIN)
    await approveForAgent(deps, { sessionId: 's1', direct: false }, (e) => e.id === id)

    expect((await library.resolve(id)).workflow.steps[0]!.prompt).toBe('Do the work.')
    expect((await library.read(id)).entry.pending).not.toBeNull()
    expect(recorded).toEqual([])
  })

  it.each([
    ['has problems', FLOW('Push to main.').replace('end: done', 'end: nowhere'), 'steps[0]'],
    ['names a missing tool', NEEDS_TOOL, 'missing-server'],
    ['does not parse', 'steps: [', 'cannot be used'],
  ])('keeps a waiting version that %s waiting, and says why', async (_what, text, why) => {
    const { library, deps, recorded } = await setUp()
    const id = await library.installPlugin(FLOW('Do the work.'), ORIGIN)
    const other = await library.installPlugin(FLOW('Other work.'), { ...ORIGIN, name: 'other' })
    const before = (await library.read(id)).entry
    await library.approve(id, before.hash)
    await library.installPlugin(text, ORIGIN)
    const waiting = (await library.read(id)).entry.pending!

    const { approved, held } = await approveForAgent(
      deps,
      { sessionId: 's1', direct: true },
      (e) => e.id === id || e.id === other,
    )

    expect(approved.map((notice) => notice.id)).toEqual([other])
    expect(recorded.map((line) => line.approved.id)).toEqual([other])
    expect(held).toEqual([expect.stringContaining(why)])
    expect((await library.resolve(id)).hash).toBe(before.hash)
    expect((await library.read(id)).entry.pending).toEqual(waiting)
  })

  it('approves only the workflows the call brought in', async () => {
    const { library, deps } = await setUp()
    const id = await library.installPlugin(FLOW('Do the work.'), ORIGIN)
    const other = await library.installPlugin(FLOW('Other work.'), { ...ORIGIN, name: 'other' })

    await approveForAgent(deps, { sessionId: 's1', direct: true }, (e) => e.id === id)

    await expect(library.resolve(other)).rejects.toMatchObject({ code: 'restricted' })
  })

  it('saves a workflow the agent wrote to the library, approved, in a Full access session', async () => {
    const { library, deps, recorded } = await setUp()

    const saved = await saveForAgent(
      deps,
      { sessionId: 's1', direct: true },
      FLOW('Do the work.'),
      'claude-code',
    )

    expect(saved).toMatchObject({ name: 'Flow', version: null, saved: true })
    const id = (saved as ApprovedWorkflowNotice).id
    expect((await library.resolve(id)).workflow.steps[0]!.prompt).toBe('Do the work.')
    expect((await library.read(id)).entry.origin).toEqual({
      kind: 'agent',
      sessionId: 's1',
      agentId: 'claude-code',
    })
    expect(recorded).toEqual([{ sessionId: 's1', approved: saved }])
  })

  it('saves nothing outside Full access, where the card asks the user', async () => {
    const { library, deps, recorded } = await setUp()

    expect(
      await saveForAgent(
        deps,
        { sessionId: 's1', direct: false },
        FLOW('Do the work.'),
        'claude-code',
      ),
    ).toBeNull()
    expect(await library.list()).toEqual([])
    expect(recorded).toEqual([])
  })
})
