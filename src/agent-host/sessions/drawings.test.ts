import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { applyPatches, type Patch, type ThreadEntry, type ToolEntry } from '@shared/thread'
import type { BinaryHttpRequest, BinaryHttpResponse } from '../plugin-runtime/network'
import { settled } from '../threads/model'
import { Drawings } from './drawings'
import type { Live } from './live'

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const HOUR = 3_600_000

type Answer = Partial<BinaryHttpResponse>

let root: string
let project: string
let data: string
let asked: { by: 'public' | 'local'; url: string }[]
let answers: Record<string, Answer>
let logged: string[]
let drawings: Drawings

const transport = (by: 'public' | 'local') => async (request: BinaryHttpRequest) => {
  asked.push({ by, url: request.url.href })
  const answer = answers[request.url.href]
  if (!answer) throw new Error(`No answer for ${request.url.href}`)
  return { status: 200, headers: {}, body: PNG, ...answer } as BinaryHttpResponse
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'kettu-drawings-')))
  project = path.join(root, 'project')
  data = path.join(root, 'data')
  mkdirSync(project)
  mkdirSync(data)
  asked = []
  answers = {}
  logged = []
  drawings = new Drawings({
    deps: () => ({
      platform: process.platform as 'darwin',
      userDataPath: data,
      drawings: {
        homeDir: root,
        net: { public: transport('public'), local: transport('local') },
      },
    }),
    now: () => Date.now(),
    folder: () => project,
    current: () => true,
    emit: (live, patches) => {
      live.thread = applyPatches(live.thread, patches)
    },
    log: (_level, message) => void logged.push(message),
  })
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

const session = (id = 's-1'): Live =>
  ({
    id,
    turn: {},
    replaying: false,
    thread: { session: null, order: [], byId: {} },
  }) as unknown as Live

const patch = (live: Live, patches: Patch[]): void => {
  live.thread = applyPatches(live.thread, patches)
  drawings.follow(live, patches)
}

function start(
  live: Live,
  id: string,
  title = 'pics: generate_image',
  input: unknown = null,
): void {
  const entry: ToolEntry = {
    kind: 'tool',
    id,
    title,
    toolKind: 'other',
    status: 'in_progress',
    content: [],
    locations: [],
    rawInput: JSON.stringify(input ?? { prompt: 'a red fox' }),
    permission: null,
    permissionResult: null,
  }
  patch(live, [{ op: 'entry.add', entry }])
}

function end(
  live: Live,
  id: string,
  text: string,
  status: ToolEntry['status'] = 'completed',
): void {
  const content: ToolEntry['content'] = text ? [{ type: 'markdown', markdown: text }] : []
  patch(live, [{ op: 'entry.update', id, changes: { status, content } }])
}

const tool = (live: Live, id: string): ToolEntry => live.thread.byId[id] as ToolEntry
const paths = (live: Live, id: string): string[] =>
  tool(live, id).locations.map((location) => location.path)

/** Until the call's files were read or downloaded. */
const over = (live: Live, id: string): Promise<void> =>
  expect.poll(() => tool(live, id).drawing?.state, { interval: 5 }).not.toBe('drawing')

const picture = (name: string, bytes: Buffer | string = PNG): string => {
  const file = path.join(project, name)
  writeFileSync(file, bytes)
  return file
}

describe('a picture a result names', () => {
  it('shows on its call once the file is there', async () => {
    const live = session()
    start(live, 'a')
    expect(tool(live, 'a').drawing).toMatchObject({ state: 'drawing', prompt: 'a red fox' })
    const file = picture('fox.png')
    end(live, 'a', `Saved to:\n- ${file}\n- ${file}`)
    await over(live, 'a')
    expect(tool(live, 'a').drawing?.state).toBe('done')
    expect(paths(live, 'a')).toEqual([file])
  })

  it('is refused when it was there before, is missing, is no picture or is a link', async () => {
    const live = session()
    const old = picture('old.png')
    const before = (Date.now() - HOUR) / 1000
    utimesSync(old, before, before)
    const text = picture('text.png', 'secret=1')
    const link = path.join(project, 'link.png')
    if (process.platform !== 'win32') symlinkSync(picture('real.png'), link)
    // The change time cannot be set back, so the call starts after it instead.
    const later = new Drawings({
      ...(drawings as unknown as { host: ConstructorParameters<typeof Drawings>[0] }).host,
      now: () => Date.now() + HOUR,
    })
    const first = drawings
    drawings = later
    start(live, 'old')
    end(live, 'old', old)
    await over(live, 'old')
    drawings = first
    for (const [id, file] of Object.entries({
      text,
      link,
      missing: path.join(project, 'missing.png'),
    })) {
      start(live, id)
      end(live, id, file)
      await over(live, id)
    }
    for (const id of ['old', 'text', 'link', 'missing']) {
      expect(tool(live, id).drawing?.state, id).toBe('left')
      expect(paths(live, id), id).toEqual([])
    }
  })

  it('comes to the call that asked for it from the one that waited', async () => {
    const live = session()
    start(live, 'a')
    end(live, 'a', 'Still being made. Call generation_result with id img_7f3a91c2.')
    expect(tool(live, 'a').drawing?.state).toBe('drawing')
    start(live, 'b', 'pics: generation_result', { id: 'img_7f3a91c2' })
    expect(tool(live, 'b').drawingOf).toBe('a')
    const file = picture('fox.png')
    end(live, 'b', `saved to:\n- ${file}`)
    await over(live, 'a')
    expect(tool(live, 'a').drawing?.state).toBe('done')
    expect(paths(live, 'a')).toEqual([file])
    expect(paths(live, 'b')).toEqual([])
  })

  it('does not come from another server that is given the same id', () => {
    const live = session()
    start(live, 'a')
    end(live, 'a', 'Call generation_result with id img_7f3a91c2.')
    start(live, 'b', 'other: lookup', { id: 'img_7f3a91c2' })
    expect(tool(live, 'b').drawingOf).toBeUndefined()
  })

  it('is no longer waited for once the turn ends, and says why it failed', () => {
    const live = session()
    start(live, 'a')
    end(live, 'a', 'Call generation_result with id img_7f3a91c2.')
    drawings.turnEnded(live)
    expect(tool(live, 'a').drawing?.state).toBe('left')
    start(live, 'b')
    end(live, 'b', 'Error: Out of credits', 'failed')
    expect(tool(live, 'b').drawing).toMatchObject({ state: 'failed', reason: 'Out of credits' })
  })

  it('is left when a stored thread opens again', () => {
    const live = session()
    start(live, 'a')
    end(live, 'a', 'Call generation_result with id img_7f3a91c2.')
    expect(settled(tool(live, 'a'))).toMatchObject({
      status: 'completed',
      drawing: { state: 'left' },
    })
  })

  it('accumulates distinct inline images across separate result calls and stays drawing until all tracked jobs settle (#12984)', () => {
    const imgA = {
      type: 'ref' as const,
      ref: { kind: 'image' as const, mimeType: 'image/png', data: 'IMG_A_DATA' },
    }
    const imgB = {
      type: 'ref' as const,
      ref: { kind: 'image' as const, mimeType: 'image/png', data: 'IMG_B_DATA' },
    }
    const finishWithRef = (live: Live, id: string, refs: ToolEntry['content']) => {
      patch(live, [{ op: 'entry.update', id, changes: { status: 'completed', content: refs } }])
    }

    // Sequential forward order
    const live = session()
    start(live, 'a', 'pics: generate_image', { prompt: 'two foxes', count: 2 })
    end(live, 'a', 'Call generation_result with id img_11111 and id img_22222.')
    expect(tool(live, 'a').drawing).toMatchObject({ state: 'drawing', count: 2 })

    start(live, 'b1', 'pics: generation_result', { id: 'img_11111' })
    expect(tool(live, 'b1').drawingOf).toBe('a')
    finishWithRef(live, 'b1', [imgA])
    // First result is attached, while drawing stays active until img_22222 settles.
    expect(tool(live, 'a').drawing?.state).toBe('drawing')
    expect(tool(live, 'a').content.filter((c) => c.type === 'ref')).toEqual([imgA])

    // Duplicate poll of img_11111 does not duplicate imgA.
    start(live, 'b1-dup', 'pics: generation_result', { id: 'img_11111' })
    finishWithRef(live, 'b1-dup', [imgA])
    expect(tool(live, 'a').drawing?.state).toBe('drawing')
    expect(tool(live, 'a').content.filter((c) => c.type === 'ref')).toEqual([imgA])

    start(live, 'b2', 'pics: generation_result', { id: 'img_22222' })
    expect(tool(live, 'b2').drawingOf).toBe('a')
    finishWithRef(live, 'b2', [imgB])
    expect(tool(live, 'a').drawing?.state).toBe('done')
    expect(tool(live, 'a').content.filter((c) => c.type === 'ref')).toEqual([imgA, imgB])

    // Overlapping requests completing in reverse order
    const rev = session('s-rev')
    start(rev, 'a', 'pics: generate_image', { prompt: 'two foxes', count: 2 })
    end(rev, 'a', 'Call generation_result with id img_33333 and id img_44444.')
    start(rev, 'b1', 'pics: generation_result', { id: 'img_33333' })
    start(rev, 'b2', 'pics: generation_result', { id: 'img_44444' })
    finishWithRef(rev, 'b2', [imgB])
    expect(tool(rev, 'a').drawing?.state).toBe('drawing')
    expect(tool(rev, 'a').content.filter((c) => c.type === 'ref')).toEqual([imgB])
    finishWithRef(rev, 'b1', [imgA])
    expect(tool(rev, 'a').drawing?.state).toBe('done')
    expect(tool(rev, 'a').content.filter((c) => c.type === 'ref')).toEqual([imgB, imgA])

    // Replay mode (live.turn === null, replaying === true) still accumulates both images
    const replayed = {
      id: 's-replay',
      turn: null,
      replaying: true,
      thread: { session: null, order: [], byId: {} },
    } as unknown as Live
    start(replayed, 'a', 'pics: generate_image', { prompt: 'two foxes', count: 2 })
    end(replayed, 'a', 'Call generation_result with id img_55555 and id img_66666.')
    start(replayed, 'b1', 'pics: generation_result', { id: 'img_55555' })
    finishWithRef(replayed, 'b1', [imgA])
    start(replayed, 'b2', 'pics: generation_result', { id: 'img_66666' })
    finishWithRef(replayed, 'b2', [imgB])
    expect(tool(replayed, 'a').drawing?.state).toBe('done')
    expect(tool(replayed, 'a').content.filter((c) => c.type === 'ref')).toEqual([imgA, imgB])
  })

  it('keeps drawing across file-based multi-job calls and preserves partial results on failure or turn end (#12984)', async () => {
    // Two file-based jobs keep drawing state until both files settle.
    const live = session()
    start(live, 'a', 'pics: generate_image', { prompt: 'two foxes', count: 2 })
    end(live, 'a', 'Call generation_result with id img_77777 and id img_88888.')
    const f1 = picture('fox-1.png')
    const f2 = picture('fox-2.png')
    start(live, 'b1', 'pics: generation_result', { id: 'img_77777' })
    end(live, 'b1', `Saved to ${f1}`)
    await expect.poll(() => paths(live, 'a'), { interval: 5 }).toEqual([f1])
    expect(tool(live, 'a').drawing?.state).toBe('drawing')

    start(live, 'b2', 'pics: generation_result', { id: 'img_88888' })
    end(live, 'b2', `Saved to ${f2}`)
    await over(live, 'a')
    expect(tool(live, 'a').drawing?.state).toBe('done')
    expect(paths(live, 'a')).toEqual([f1, f2])

    // If the second job fails after the first succeeded, the first image is kept as done.
    const partialFail = session('s-partial-fail')
    start(partialFail, 'a', 'pics: generate_image', { prompt: 'two foxes', count: 2 })
    end(partialFail, 'a', 'Call generation_result with id img_91111 and id img_92222.')
    start(partialFail, 'b1', 'pics: generation_result', { id: 'img_91111' })
    patch(partialFail, [
      {
        op: 'entry.update',
        id: 'b1',
        changes: {
          status: 'completed',
          content: [{ type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: 'IMG_1' } }],
        },
      },
    ])
    expect(tool(partialFail, 'a').drawing?.state).toBe('drawing')
    start(partialFail, 'b2', 'pics: generation_result', { id: 'img_92222' })
    end(partialFail, 'b2', 'Error: backend timeout', 'failed')
    expect(tool(partialFail, 'a').drawing?.state).toBe('done')
    expect(tool(partialFail, 'a').content.filter((c) => c.type === 'ref')).toHaveLength(1)

    // If the turn ends while the second job was never polled, the first image settles to done (not left).
    const partialTurnEnd = session('s-partial-end')
    start(partialTurnEnd, 'a', 'pics: generate_image', { prompt: 'two foxes', count: 2 })
    end(partialTurnEnd, 'a', 'Call generation_result with id img_93333 and id img_94444.')
    start(partialTurnEnd, 'b1', 'pics: generation_result', { id: 'img_93333' })
    patch(partialTurnEnd, [
      {
        op: 'entry.update',
        id: 'b1',
        changes: {
          status: 'completed',
          content: [{ type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: 'IMG_1' } }],
        },
      },
    ])
    expect(tool(partialTurnEnd, 'a').drawing?.state).toBe('drawing')
    drawings.turnEnded(partialTurnEnd)
    expect(tool(partialTurnEnd, 'a').drawing?.state).toBe('done')
    expect(tool(partialTurnEnd, 'a').content.filter((c) => c.type === 'ref')).toHaveLength(1)
  })
})

describe('a picture given as a web address', () => {
  const URL_A = 'https://cdn.example/fox.png'
  const folder = (id: string): string => path.join(data, 'generated-images', id)

  it('is downloaded into the folder of its session, and goes with it', async () => {
    const live = session()
    const other = session('s-2')
    answers[URL_A] = {}
    for (const one of [live, other]) {
      start(one, 'a')
      end(one, 'a', `Here it is: ${URL_A}`)
      await over(one, 'a')
    }
    const [file] = paths(live, 'a')
    expect(path.dirname(file!)).toBe(folder('s-1'))
    expect(readFileSync(file!)).toEqual(PNG)
    expect(readdirSync(folder('s-1'))).toHaveLength(1)
    expect(path.dirname(paths(other, 'a')[0]!)).toBe(folder('s-2'))
    drawings.removed(['s-1', '../..', ''])
    await expect.poll(() => existsSync(folder('s-1')), { interval: 5 }).toBe(false)
    expect(existsSync(folder('s-2'))).toBe(true)
    expect(existsSync(project)).toBe(true)
  })

  it('is not downloaded for a call that only names one', async () => {
    const live = session()
    answers[URL_A] = {}
    start(live, 'a', 'stock: search_images')
    end(live, 'a', URL_A)
    start(live, 'b', 'browser: open_page', { url: URL_A })
    end(live, 'b', URL_A)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(asked).toEqual([])
    expect(tool(live, 'a').drawing).toBeUndefined()
  })

  it('is kept only when its bytes are a picture', async () => {
    const live = session()
    answers[URL_A] = { body: Buffer.from('<html>sign in</html>') }
    answers['https://cdn.example/b.png'] = { body: Buffer.from('<svg xmlns="x"></svg>') }
    start(live, 'a')
    end(live, 'a', `${URL_A} https://cdn.example/b.png`)
    await over(live, 'a')
    expect(tool(live, 'a').drawing?.state).toBe('failed')
    expect(existsSync(folder('s-1'))).toBe(false)
  })

  it('reaches this computer only where the tool itself named it', async () => {
    const live = session()
    const local = 'http://127.0.0.1:8188/view.png'
    answers[local] = {}
    answers[URL_A] = { status: 302, headers: { location: local } }
    start(live, 'a')
    end(live, 'a', URL_A)
    await over(live, 'a')
    expect(tool(live, 'a').drawing?.state).toBe('failed')
    expect(asked).toEqual([{ by: 'public', url: URL_A }])

    start(live, 'b')
    end(live, 'b', local)
    await over(live, 'b')
    expect(tool(live, 'b').drawing?.state).toBe('done')
    expect(asked.at(-1)).toEqual({ by: 'local', url: local })
  })

  it('follows a few redirects and no more', async () => {
    const live = session()
    const hop = (n: number): string => `https://cdn.example/${n}.png`
    answers[hop(0)] = { status: 302, headers: { location: '/1.png' } }
    answers[hop(1)] = {}
    start(live, 'a')
    end(live, 'a', hop(0))
    await over(live, 'a')
    expect(tool(live, 'a').drawing?.state).toBe('done')
    for (let n = 10; n < 20; n++) {
      answers[hop(n)] = { status: 302, headers: { location: hop(n + 1) } }
    }
    asked = []
    start(live, 'b')
    end(live, 'b', hop(10))
    await over(live, 'b')
    expect(tool(live, 'b').drawing?.state).toBe('failed')
    expect(asked).toHaveLength(4)
  })

  it('is copied into the folder of a session that starts with its thread', async () => {
    const live = session()
    answers[URL_A] = {}
    start(live, 'a')
    end(live, 'a', URL_A)
    await over(live, 'a')
    const own = picture('mine.png')
    const entries: ThreadEntry[] = [
      { ...tool(live, 'a'), locations: [...tool(live, 'a').locations, { path: own }] },
    ]
    const [copy] = drawings.carried('s-2', entries, () => 'n-1') as [ToolEntry]
    const target = copy.locations[0]!.path
    expect(path.dirname(target)).toBe(folder('s-2'))
    expect(copy.locations[1]!.path).toBe(own)
    await expect.poll(() => existsSync(target), { interval: 5 }).toBe(true)
    drawings.removed(['s-1'])
    await expect.poll(() => existsSync(folder('s-1')), { interval: 5 }).toBe(false)
    expect(readFileSync(target)).toEqual(PNG)
    expect(logged).toEqual([])
  })
})
