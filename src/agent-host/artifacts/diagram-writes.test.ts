import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DIAGRAM_FILE,
  diagramText,
  isPlaced,
  parseDiagram,
  type Diagram,
} from '@shared/diagram/format'
import { startThreadService } from '../threads/service'
import { ThreadStoreError, type ThreadStore } from '../threads/store'
import { writeDiagram } from './diagram-writes'
import { ArtifactStore } from './store'
import { ArtifactTools } from './tools'
import { ArtifactTypes } from './types/registry'

const closers: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const close of closers.splice(0)) await close()
})

function threadsAt(folder: string) {
  const pending = new Map<number, { resolve(value: unknown): void; reject(e: unknown): void }>()
  let next = 0
  const handle = startThreadService(
    { file: path.join(folder, 'state', 'threads.db'), contentDir: path.join(folder, 'content') },
    (reply) => {
      if (reply.type !== 'result' && reply.type !== 'error') return
      const waiting = pending.get(reply.id)
      pending.delete(reply.id)
      if (reply.type === 'result') waiting?.resolve(reply.value)
      else waiting?.reject(new ThreadStoreError(reply.message, reply.code, reply.data))
    },
  )
  const send = (request: object): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = ++next
      pending.set(id, { resolve, reject })
      handle({ id, ...request } as never)
    })
  const ask = (op: string) => (name: string, params: unknown) =>
    send({ op, call: { name, params } })
  return {
    store: { artifact: ask('artifact'), runtime: ask('runtime') } as unknown as ThreadStore,
    close: () => send({ op: 'close' }),
  }
}

const FLOW = `flowchart LR
  a([Start]) --> b[Review]
  b --> c[Ship]`

async function fixture() {
  const folder = await mkdtemp(path.join(tmpdir(), 'kettu-diagram-writes-'))
  const threads = threadsAt(folder)
  let liveTurn: object | null = null
  const store = new ArtifactStore({
    threads: threads.store,
    contentDir: path.join(folder, 'content'),
    log: () => {},
    changed: () => {},
    version: () => {},
    activity: () => {},
  })
  closers.push(async () => {
    store.canvases.dropAll()
    store.stop()
    await threads.close()
    await rm(folder, { recursive: true, force: true })
  })
  const types = new ArtifactTypes()
  const tools = new ArtifactTools({
    store,
    sessionTitle: () => 'Agent',
    runningTurn: (session) => (liveTurn ? { session, current: () => liveTurn !== null } : null),
  })
  const caller = { sessionId: 's1', project: folder }
  const created = await tools.call(caller, 'create_artifact_from_type', {
    type: 'diagram',
    title: 'Flow',
    files: [{ path: 'diagram.mmd', content: FLOW }],
  })
  if (created.isError) throw new Error(JSON.stringify(created))
  const id = (created.structuredContent as { id: string }).id

  const readHead = async (): Promise<{ version: number; diagram: Diagram }> => {
    const found = await store.get(id)
    const file = found.files.find((f) => f.path === DIAGRAM_FILE)!
    const parsed = parseDiagram((await store.bytes(found, file)).toString('utf8'))
    if (!('diagram' in parsed)) throw new Error(parsed.problems.join(' '))
    return { version: found.version.version, diagram: parsed.diagram }
  }
  const startTurn = () => {
    liveTurn = {}
    return liveTurn
  }
  const endTurn = () => {
    liveTurn = null
    store.stopUsing('s1')
  }
  const agentUpdate = (input: Record<string, unknown>) =>
    tools.call(caller, 'update_artifact', { id, ...input })

  return { id, store, types, readHead, startTurn, endTurn, agentUpdate }
}

describe('host-side diagram editing, node locks, and concurrent merge', () => {
  it('locks only the node an agent is writing or wrote this turn, letting other nodes be edited', async () => {
    const { id, store, types, readHead, startTurn, endTurn, agentUpdate } = await fixture()
    const v1 = await readHead()
    const pageId = v1.diagram.pages[0]!.id

    // Streaming agent write to node `b` locks `b` even before its version lands.
    const turn = startTurn()
    store.setWriting(id, { session: 's1', current: () => turn !== null }, 'call-1', {
      call: 'call-1',
      live: true,
      path: DIAGRAM_FILE,
      place: { kind: 'node', page: pageId, id: 'b' },
      text: null,
      replacing: null,
    })

    const editNode = (base: Diagram, nodeId: string, text: string): Diagram => ({
      ...base,
      pages: base.pages.map((p) => ({
        ...p,
        nodes: p.nodes.map((n) => (n.id === nodeId ? { ...n, text } : n)),
      })),
    })

    await expect(
      writeDiagram(store, types, {
        id,
        baseVersion: 1,
        text: diagramText(editNode(v1.diagram, 'b', 'User edited B')),
      }),
    ).rejects.toMatchObject({ reason: 'conflict' })

    // Editing another node `a` succeeds while `b` is being written.
    const savedA = await writeDiagram(store, types, {
      id,
      baseVersion: 1,
      text: diagramText(editNode(v1.diagram, 'a', 'Start here')),
    })
    expect(savedA.version).toBe(2)

    // Agent finishes its write to `b` -> `b` is now held for the rest of the turn.
    const res = await agentUpdate({
      base_version: 1,
      edits: [{ old_text: '"text": "Review"', new_text: '"text": "Code review"' }],
    })
    expect(res.isError).toBeFalsy()
    const v3 = await readHead()
    expect(v3.version).toBe(3)
    expect(v3.diagram.pages[0]!.nodes.find((n) => n.id === 'a')?.text).toBe('Start here')
    expect(v3.diagram.pages[0]!.nodes.find((n) => n.id === 'b')?.text).toBe('Code review')

    // Still locked until the turn ends.
    await expect(
      writeDiagram(store, types, {
        id,
        baseVersion: 3,
        text: diagramText(editNode(v3.diagram, 'b', 'Conflict edit')),
      }),
    ).rejects.toMatchObject({ reason: 'conflict' })

    // Editing `c` while `b` is held still succeeds.
    const savedC = await writeDiagram(store, types, {
      id,
      baseVersion: 3,
      text: diagramText(editNode(v3.diagram, 'c', 'Deploy')),
    })
    expect(savedC.version).toBe(4)

    // Once the turn ends, `b` can be edited again.
    endTurn()
    const v4 = await readHead()
    const savedB = await writeDiagram(store, types, {
      id,
      baseVersion: 4,
      text: diagramText(editNode(v4.diagram, 'b', 'Final review')),
    })
    expect(savedB.version).toBe(5)
  })

  it('merges concurrent user and agent edits in both orders without moving user-moved nodes', async () => {
    const { id, store, types, readHead, agentUpdate } = await fixture()
    const v1 = await readHead()
    const p1 = v1.diagram.pages[0]!
    const origB = p1.nodes.find((n) => n.id === 'b')!

    // Order 1 (User first): User moves `a` to (42, 188), recolors it, and adds node `u` + edge.
    const userV2: Diagram = {
      pages: [
        {
          ...p1,
          nodes: [
            ...p1.nodes.map((n) =>
              n.id === 'a' ? { ...n, x: 42, y: 188, color: 'violet' as const } : n,
            ),
            {
              id: 'u',
              shape: 'note',
              text: 'Keep fast',
              color: 'amber',
              x: 42,
              y: 280,
              w: 168,
              h: 76,
            },
          ],
          edges: [...p1.edges, { from: 'u', to: 'a', dashed: true }],
        },
      ],
    }
    const saved = await writeDiagram(store, types, {
      id,
      baseVersion: 1,
      text: diagramText(userV2),
    })
    expect(saved.version).toBe(2)

    // Agent submits Mermaid from base_version 1 renaming `c` and adding `d` (unplaced).
    const agentRes = await agentUpdate({
      base_version: 1,
      files: [
        {
          path: 'diagram.mmd',
          content:
            'flowchart LR\n  a([Start]) --> b[Review]\n  b --> c[Release]\n  c --> d[Monitor]',
        },
      ],
    })
    expect(agentRes.isError).toBeFalsy()

    const v3 = await readHead()
    expect(v3.version).toBe(3)
    const p3 = v3.diagram.pages[0]!
    // User's moved node `a` and added note `u` stay put to the pixel!
    expect(p3.nodes.find((n) => n.id === 'a')).toMatchObject({ x: 42, y: 188, color: 'violet' })
    expect(p3.nodes.find((n) => n.id === 'u')).toMatchObject({ x: 42, y: 280, text: 'Keep fast' })
    expect(p3.nodes.find((n) => n.id === 'b')).toMatchObject({ x: origB.x, y: origB.y })
    // Agent's edit to `c` and new placed node `d` + edge `c -> d` are both present!
    expect(p3.nodes.find((n) => n.id === 'c')?.text).toBe('Release')
    const nodeD = p3.nodes.find((n) => n.id === 'd')!
    expect(nodeD).toBeDefined()
    expect(isPlaced(nodeD)).toBe(true)
    expect(p3.edges.some((e) => e.from === 'c' && e.to === 'd')).toBe(true)
    expect(p3.edges.some((e) => e.from === 'u' && e.to === 'a')).toBe(true)

    // Order 2 (Agent first): Agent updates `d` to v4 while user edits `a` from v3.
    const agentV4 = await agentUpdate({
      base_version: 3,
      edits: [{ old_text: '"text": "Monitor"', new_text: '"text": "Observe metrics"' }],
    })
    expect(agentV4.isError).toBeFalsy()

    const userFromV3: Diagram = {
      pages: [
        {
          ...p3,
          nodes: p3.nodes.map((n) => (n.id === 'a' ? { ...n, x: 96, y: 210 } : n)),
        },
      ],
    }
    const mergedUser = await writeDiagram(store, types, {
      id,
      baseVersion: 3,
      text: diagramText(userFromV3),
    })
    expect(mergedUser.version).toBe(5)
    expect(mergedUser.merged).toBe(true)
    const v5 = await readHead()
    expect(v5.diagram.pages[0]!.nodes.find((n) => n.id === 'a')).toMatchObject({ x: 96, y: 210 })
    expect(v5.diagram.pages[0]!.nodes.find((n) => n.id === 'd')?.text).toBe('Observe metrics')
  })

  it('skips creating a new version when a save matches the current head unchanged', async () => {
    const { id, store, types, readHead } = await fixture()
    const v1 = await readHead()
    const res = await writeDiagram(store, types, {
      id,
      baseVersion: 1,
      text: diagramText(v1.diagram),
    })
    expect(res.version).toBe(1)
    expect((await readHead()).version).toBe(1)
  })

  it('rejects writeDiagram with baseVersion ahead of head as a conflict without overwriting', async () => {
    const { id, store, types, readHead } = await fixture()
    const v1 = await readHead()
    const edited: Diagram = {
      ...v1.diagram,
      pages: v1.diagram.pages.map((p) => ({
        ...p,
        nodes: p.nodes.map((n) => (n.id === 'a' ? { ...n, text: 'Keep v2' } : n)),
      })),
    }
    const saved = await writeDiagram(store, types, {
      id,
      baseVersion: 1,
      text: diagramText(edited),
    })
    expect(saved.version).toBe(2)

    await expect(
      writeDiagram(store, types, {
        id,
        baseVersion: 99,
        text: diagramText(v1.diagram),
      }),
    ).rejects.toMatchObject({ code: 'conflict', reason: 'conflict' })

    // Even when text matches head, a future baseVersion must still report conflict.
    const v2 = await readHead()
    await expect(
      writeDiagram(store, types, {
        id,
        baseVersion: 99,
        text: diagramText(v2.diagram),
      }),
    ).rejects.toMatchObject({ code: 'conflict', reason: 'conflict' })

    const after = await readHead()
    expect(after.version).toBe(2)
    expect(after.diagram.pages[0]!.nodes.find((n) => n.id === 'a')?.text).toBe('Keep v2')
  })

  it('merges concurrent delete and edit on parallel edges without resurrecting the deleted edge', async () => {
    const { id, store, types, readHead, agentUpdate } = await fixture()
    // Replace v1 with a page containing two parallel edges between a and b.
    const initRes = await agentUpdate({
      base_version: 1,
      files: [{ path: 'diagram.mmd', content: 'flowchart LR\n  a[A] -->|x| b[B]\n  a -->|y| b' }],
    })
    expect(initRes.isError).toBeFalsy()
    const v2 = await readHead()
    const p2 = v2.diagram.pages[0]!
    expect(p2.edges).toHaveLength(2)

    // User deletes edge "x", leaving only "y".
    const userDeletedX: Diagram = {
      pages: [{ ...p2, edges: p2.edges.filter((e) => e.text !== 'x') }],
    }
    const savedUser = await writeDiagram(store, types, {
      id,
      baseVersion: v2.version,
      text: diagramText(userDeletedX),
    })
    expect(savedUser.version).toBe(3)

    // Agent concurrently edits "y" -> "y2" from v2 (which still has "x").
    const agentRes = await agentUpdate({
      base_version: v2.version,
      files: [{ path: 'diagram.mmd', content: 'flowchart LR\n  a[A] -->|x| b[B]\n  a -->|y2| b' }],
    })
    expect(agentRes.isError).toBeFalsy()

    const v4 = await readHead()
    expect(v4.diagram.pages[0]!.edges).toHaveLength(1)
    expect(v4.diagram.pages[0]!.edges[0]).toMatchObject({ from: 'a', to: 'b', text: 'y2' })
  })
})
