import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MAX_CONFIG_BACKUPS } from '../config-backup'
import { approveForAgent } from './agent-approval'
import { WorkflowLibrary, workflowsFile, type CommunityOrigin, type PluginOrigin } from './library'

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
const URL = 'https://github.com/o/r/blob/main/flow.yaml'
const FIRST = FLOW('First version.')
const SECOND = FLOW('Second version.')
const MINE = FLOW('My own words.')

async function open(root: string, upstream: { text: string }) {
  const library = new WorkflowLibrary({
    dir: path.join(root, 'workflows'),
    approvedDir: path.join(root, 'workflow-approved'),
    replacedDir: path.join(root, 'workflow-replaced'),
    file: workflowsFile(root, () => {}),
    knownTools: () => ({ mcp: new Set(), skills: new Set() }),
    log: () => {},
    fetch: (() => Promise.resolve(new Response(upstream.text))) as typeof fetch,
  })
  await library.load()
  return library
}

/** A workflow approved at its first version, with the second waiting beside it. */
async function setUp() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'kettu-wf-replaced-'))
  dirs.push(root)
  const upstream = { text: FIRST }
  const library = await open(root, upstream)
  const { id, hash } = await library.add({ kind: 'url', url: URL })
  await library.approve(id, hash)
  upstream.text = SECOND
  const waiting = (await library.update(id)).entry.pending!
  const file = path.join(root, 'workflows', `${id}.yaml`)
  const copies = path.join(root, 'workflow-replaced', id)
  return { root, upstream, library, id, waiting, file, copies }
}

const kept = (folder: string) =>
  existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith('.yaml')) : []

describe('approving a waiting version over the user’s own edits (#9098)', () => {
  it('replaces an unedited file as before, with no copy', async () => {
    const { library, id, waiting, file, copies } = await setUp()
    expect(waiting.edited).toBe(false)

    const done = await library.approve(id, waiting.hash)

    expect(done).toMatchObject({ approval: 'approved', hash: waiting.hash, pending: null })
    expect(done.replacedCopy).toBeUndefined()
    expect(readFileSync(file, 'utf8')).toBe(SECOND)
    expect(kept(copies)).toEqual([])
  })

  it('keeps a copy of an edit the user approved, and Undo puts all of it back', async () => {
    const { root, upstream, library, id, waiting, file, copies } = await setUp()
    await library.saveUserWorkflow({ workflowId: id, text: MINE, approve: true })
    const before = await library.read(id)
    expect(before.entry).toMatchObject({ approval: 'approved', pending: { edited: true } })

    const { replacedCopy } = await library.approve(id, waiting.hash)
    expect(readFileSync(file, 'utf8')).toBe(SECOND)
    expect(kept(copies)).toEqual([`${replacedCopy}.yaml`])
    expect(readFileSync(path.join(copies, `${replacedCopy}.yaml`), 'utf8')).toBe(MINE)
    // A copy is never a workflow of its own.
    expect((await library.list()).map((entry) => entry.id)).toEqual([id])
    await library.flush()

    const again = await open(root, upstream)
    await again.undoApprove(id, replacedCopy!)
    expect(readFileSync(file, 'utf8')).toBe(MINE)
    expect(await again.read(id)).toEqual(before)
    expect((await again.resolve(id)).workflow.steps[0]!.prompt).toBe('My own words.')
  })

  it('tells an edit made outside the editor by its content, up to the approval', async () => {
    const { library, id, waiting, file } = await setUp()
    writeFileSync(file, MINE, 'utf8')
    const shown = await library.read(id)
    expect(shown.entry).toMatchObject({ approval: 'changed', pending: { edited: true } })
    const latest = FLOW('Written after the card was drawn.')
    writeFileSync(file, latest, 'utf8')

    const { replacedCopy } = await library.approve(id, waiting.hash)
    const undone = await library.undoApprove(id, replacedCopy!)

    expect(readFileSync(file, 'utf8')).toBe(latest)
    expect(undone).toMatchObject({ approval: 'changed', pending: { hash: waiting.hash } })
    expect((await library.read(id)).approved?.text).toBe(FIRST)

    // The same text written again is no edit, whatever the file's time says.
    writeFileSync(file, FIRST, 'utf8')
    expect((await library.read(id)).entry.pending?.edited).toBe(false)
  })

  it('replaces nothing when the copy cannot be kept', async () => {
    const { root, library, id, waiting, file } = await setUp()
    await library.saveUserWorkflow({ workflowId: id, text: MINE, approve: true })
    const before = await library.read(id)
    writeFileSync(path.join(root, 'workflow-replaced'), 'not a folder', 'utf8')

    await expect(library.approve(id, waiting.hash)).rejects.toMatchObject({ code: 'unavailable' })

    expect(readFileSync(file, 'utf8')).toBe(MINE)
    expect(await library.read(id)).toEqual(before)
  })

  it('refuses an Undo over a later change, and a copy id that is a path', async () => {
    const { library, id, waiting, file } = await setUp()
    await library.saveUserWorkflow({ workflowId: id, text: MINE, approve: true })
    const { replacedCopy } = await library.approve(id, waiting.hash)
    const later = FLOW('Edited after approving.')
    writeFileSync(file, later, 'utf8')

    await expect(library.undoApprove(id, replacedCopy!)).rejects.toMatchObject({ code: 'conflict' })
    await expect(library.undoApprove(id, `../${id}/${replacedCopy}`)).rejects.toMatchObject({
      code: 'not_found',
    })
    expect(readFileSync(file, 'utf8')).toBe(later)
  })

  it('keeps a copy when an older record cannot say whether the file was edited', async () => {
    const { root, upstream, library, id, waiting, file } = await setUp()
    await library.flush()
    const state = path.join(root, 'state', 'workflows.json')
    const data = JSON.parse(readFileSync(state, 'utf8')) as {
      entries: Record<string, { installed?: string }>
    }
    delete data.entries[id]!.installed
    writeFileSync(state, JSON.stringify(data), 'utf8')

    const older = await open(root, upstream)
    expect((await older.read(id)).entry.pending).not.toHaveProperty('edited')
    const { replacedCopy } = await older.approve(id, waiting.hash)
    await older.undoApprove(id, replacedCopy!)
    expect(readFileSync(file, 'utf8')).toBe(FIRST)
  })

  it('keeps the newest copies only, and drops them with the workflow', async () => {
    const { upstream, library, id, copies } = await setUp()
    for (let n = 0; n < MAX_CONFIG_BACKUPS + 2; n++) {
      upstream.text = FLOW(`Upstream ${n}.`)
      const { entry } = await library.update(id)
      await library.saveUserWorkflow({ workflowId: id, text: FLOW(`Mine ${n}.`), approve: true })
      await library.approve(id, entry.pending!.hash)
    }
    expect(kept(copies)).toHaveLength(MAX_CONFIG_BACKUPS)

    await library.remove(id)
    expect(existsSync(copies)).toBe(false)
  })

  it('leaves a version that would replace the user’s edits for them, not the agent', async () => {
    const { library, id, file } = await setUp()
    await library.saveUserWorkflow({ workflowId: id, text: MINE, approve: true })

    const { approved, held } = await approveForAgent(
      { library, record: () => {} },
      { sessionId: 's1', direct: true },
      (entry) => entry.id === id,
    )

    expect(approved).toEqual([])
    expect(held).toHaveLength(1)
    expect(readFileSync(file, 'utf8')).toBe(MINE)
    expect((await library.read(id)).entry.pending).toMatchObject({ edited: true })
  })
})

describe('a new version that arrives over the user’s own edits (#9344)', () => {
  const THIRD = FLOW('Third version.')
  const PLUGIN: PluginOrigin = {
    kind: 'plugin',
    pluginId: 'p0123456789ab',
    name: 'flow',
    plugin: 'P',
  }
  const LISTING = (version: string): CommunityOrigin => ({
    kind: 'community',
    listingId: 'abcdefgh23',
    version,
    handle: 'someone',
    slug: 'flow',
    official: false,
  })

  /** Each source at its first version, with `next` bringing the text its source has now. */
  async function source(kind: 'plugin' | 'marketplace' | 'github') {
    const root = mkdtempSync(path.join(os.tmpdir(), 'kettu-wf-upstream-'))
    dirs.push(root)
    const upstream = { text: FIRST }
    let library = await open(root, upstream)
    let version = 0
    const bring = async (text: string): Promise<string> => {
      upstream.text = text
      version++
      if (kind === 'plugin') return library.installPlugin(text, PLUGIN)
      if (kind === 'marketplace') {
        return (await library.installListing(text, LISTING(`1.0.${version}`))).entry.id
      }
      if (version === 1) return (await library.add({ kind: 'url', url: URL })).id
      return (await library.update(id)).entry.id
    }
    const id = await bring(FIRST)
    const file = path.join(root, 'workflows', `${id}.yaml`)
    return {
      root,
      id,
      file,
      next: bring,
      text: () => readFileSync(file, 'utf8'),
      get library() {
        return library
      },
      approve: async () => library.approve(id, (await library.read(id)).entry.hash),
      /** Starts again from what is stored, after `change` edits the workflow's record. */
      restart: async (change?: (record: Record<string, unknown>) => void) => {
        await library.flush()
        if (change) {
          const state = path.join(root, 'state', 'workflows.json')
          const data = JSON.parse(readFileSync(state, 'utf8')) as {
            entries: Record<string, Record<string, unknown>>
          }
          change(data.entries[id]!)
          writeFileSync(state, JSON.stringify(data), 'utf8')
        }
        library = await open(root, upstream)
      },
    }
  }

  it.each(['plugin', 'marketplace', 'github'] as const)(
    'sets a %s update aside, whether or not the workflow was approved',
    async (kind) => {
      for (const approved of [true, false]) {
        const s = await source(kind)
        if (approved) await s.approve()
        writeFileSync(s.file, MINE, 'utf8')

        await s.next(SECOND)

        expect(s.text()).toBe(MINE)
        await s.restart()
        const read = await s.library.read(s.id)
        expect(read.entry).toMatchObject({
          approval: approved ? 'changed' : 'pending',
          pending: { edited: true, keepable: true },
        })
        expect(read.pending?.text).toBe(SECOND)

        // A newer version takes the place of the one waiting, never of the file.
        await s.next(THIRD)
        expect(s.text()).toBe(MINE)
        expect((await s.library.read(s.id)).pending?.text).toBe(THIRD)
      }
    },
  )

  it('replaces a file nobody edited or approved, as before', async () => {
    const s = await source('plugin')
    await s.next(SECOND)
    expect(s.text()).toBe(SECOND)
    expect((await s.library.read(s.id)).entry).toMatchObject({ approval: 'pending', pending: null })
  })

  it('sets the version aside when an older record cannot say whether the file was edited', async () => {
    const s = await source('github')
    await s.restart((record) => delete record.installed)
    await s.next(SECOND)
    expect(s.text()).toBe(FIRST)
    const { pending } = (await s.library.read(s.id)).entry
    expect(pending).toMatchObject({ keepable: true })
    expect(pending).not.toHaveProperty('edited')
  })

  it('leaves the edits alone when the source has nothing new', async () => {
    for (const older of [false, true]) {
      const s = await source('github')
      await s.approve()
      if (older) await s.restart((record) => delete record.installed)
      writeFileSync(s.file, MINE, 'utf8')
      expect(await s.library.update(s.id)).toMatchObject({
        changed: false,
        entry: { approval: 'changed', pending: null },
      })
      expect(s.text()).toBe(MINE)
    }
  })

  it('takes the new version with a copy of the edits, and Undo puts them back unapproved', async () => {
    for (const approved of [true, false]) {
      const s = await source('marketplace')
      if (approved) await s.approve()
      writeFileSync(s.file, MINE, 'utf8')
      await s.next(SECOND)
      const before = await s.library.read(s.id)

      const done = await s.library.approve(s.id, before.entry.pending!.hash)
      expect(done).toMatchObject({ approval: 'approved', origin: { version: '1.0.2' } })
      expect(s.text()).toBe(SECOND)

      await s.restart()
      await s.library.undoApprove(s.id, done.replacedCopy!)
      expect(s.text()).toBe(MINE)
      expect(await s.library.read(s.id)).toEqual(before)
      await expect(s.library.resolve(s.id)).rejects.toMatchObject({ code: 'restricted' })
    }
  })

  it.each(['plugin', 'marketplace', 'github'] as const)(
    'keeps the user’s file and offers a %s version again only once there is a newer one',
    async (kind) => {
      const s = await source(kind)
      await s.approve()
      writeFileSync(s.file, MINE, 'utf8')
      await s.next(SECOND)
      const { hash } = (await s.library.read(s.id)).entry.pending!

      const kept = await s.library.keepMine(s.id, hash)
      expect(kept).toMatchObject({ approval: 'changed', pending: null })
      expect(kept.kept).toEqual({ version: kind === 'marketplace' ? '1.0.2' : null })

      await s.restart()
      await s.next(SECOND)
      expect(s.text()).toBe(MINE)
      expect((await s.library.read(s.id)).entry.pending).toBeNull()

      await s.next(THIRD)
      expect(s.text()).toBe(MINE)
      const read = await s.library.read(s.id)
      expect(read.pending).toMatchObject({ text: THIRD, edited: true })
      expect((await s.library.approve(s.id, read.pending!.hash)).kept).toBeUndefined()
    },
  )

  it('refuses to keep the file over a version other than the one shown', async () => {
    const s = await source('github')
    await s.approve()
    writeFileSync(s.file, MINE, 'utf8')
    await s.next(SECOND)
    const { hash } = (await s.library.read(s.id)).entry.pending!
    await s.next(THIRD)
    await expect(s.library.keepMine(s.id, hash)).rejects.toMatchObject({ code: 'conflict' })
    expect((await s.library.read(s.id)).pending?.text).toBe(THIRD)
  })

  it('keeps what the user saves while an update arrives', async () => {
    const s = await source('github')
    await s.approve()
    const later = FLOW('Saved after the update.')
    await Promise.all([
      s.library.saveUserWorkflow({ workflowId: s.id, text: MINE, approve: false }),
      s.next(SECOND),
      s.library.saveUserWorkflow({ workflowId: s.id, text: later, approve: false }),
    ])
    expect(s.text()).toBe(later)
    expect((await s.library.read(s.id)).pending).toMatchObject({ text: SECOND, edited: true })
  })

  it('never lets an agent approve edits its own call did not bring', async () => {
    const s = await source('plugin')
    await s.approve()
    writeFileSync(s.file, MINE, 'utf8')
    for (const text of [FIRST, SECOND]) {
      await s.next(text)
      const { approved, held } = await approveForAgent(
        { library: s.library, record: () => {} },
        { sessionId: 's1', direct: true },
        (entry) => entry.id === s.id,
      )
      expect(approved).toEqual([])
      expect(held).toHaveLength(1)
      expect(s.text()).toBe(MINE)
      expect((await s.library.read(s.id)).entry.approval).toBe('changed')
    }
  })
})
