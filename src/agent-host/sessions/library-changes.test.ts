import { describe, expect, it } from 'vitest'
import type { SessionRecord } from '../storage'
import { LibraryChanges, type LibraryChangesHost } from './library-changes'
import type { Live } from './live'

function setup(hold: string | null = null) {
  const live = (id: string, projectPath: string) =>
    ({
      id,
      record: { id, agentId: 'codex', projectPath, origin: 'user' },
      extensionPrint: 'old',
      saved: true,
      connection: {},
      releaseAfterIdle: null,
      thread: { session: {} },
    }) as unknown as Live
  const sessions = [live('a', '/a'), live('b', '/b')]
  const prints: Record<string, string> = { '/a': 'new', '/b': 'old' }
  const released: string[] = []
  const hints: string[] = []
  const changes = new LibraryChanges({
    deps: { mcp: { extensionPrint: (record: SessionRecord) => prints[record.projectPath] } },
    live: new Map(sessions.map((item) => [item.id, item])),
    botAbove: () => null,
    update: (item: Live) => void hints.push(item.id),
    restartRefusal: () => null,
    canReopen: () => true,
    holdReason: () => hold,
    release: (item: Live) => void released.push(item.id),
    refreshRelease: () => {},
    forgetCommands: () => {},
  } as unknown as LibraryChangesHost)
  return { changes, prints, released, hints, a: sessions[0]!, b: sessions[1]! }
}

const inA = (record: SessionRecord) => record.projectPath === '/a'

describe("a project's switch in open sessions", () => {
  it('lets an idle session of the project start again with its next message, and no other', () => {
    const { changes, released, hints } = setup()
    changes.changed(inA)
    expect(released).toEqual(['a'])
    expect(hints).toEqual([])
  })

  it('waits for the turn to end, and does nothing once the switch is back', () => {
    const { changes, prints, released, a, b } = setup('turn')
    changes.changed(inA)
    expect(released).toEqual([])
    expect(a.releaseAfterIdle).not.toBeNull()
    expect(b.releaseAfterIdle).toBeNull()
    prints['/a'] = 'old'
    changes.changed(inA)
    expect(a.releaseAfterIdle).toBeNull()
  })

  it('only offers a restart for any other change of the library', () => {
    const { changes, released, hints } = setup()
    changes.changed()
    expect(released).toEqual([])
    expect(hints).toEqual(['a'])
  })
})
