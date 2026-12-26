import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CONTENT_ENTRIES } from '@shared/artifact-types'
import { diagramRefKey, type ResolvedEmbeddedDiagrams } from '@shared/diagram-embed'
import { placeDiagram } from '@shared/diagram/update'
import type { ArtifactBrief } from '@shared/host-control'
import { AUTO_QUIET_MS } from './auto'
import { Sharing } from './index'

const DOC_ID = `art_${'D'.repeat(26)}`
const DIAGRAM_ID = `art_${'G'.repeat(26)}`
const PAGE = 'abcdefghijklmnopqrst'
const PAGE_URL = `https://${PAGE}.pages.example/`
const ACCOUNT = { id: '6f9619ff-8b86-d011-b42d-00c04fc964ff', email: 'ada@example.com' }
const START = 1_000_000
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const WAIT_TIMEOUT_MS = 10_000

let dir: string
let clock = START
let realSetTimeout = globalThis.setTimeout
let started: Sharing[] = []

function resolvedDiagram(digest: string, label: string): ResolvedEmbeddedDiagrams {
  const placed = placeDiagram(
    {
      title: 'Order flow',
      pages: [
        {
          id: 'main',
          name: 'Main',
          direction: 'right',
          nodes: [{ id: 'a', shape: 'step', text: label }],
          edges: [],
        },
      ],
    },
    null,
  )
  const key = diagramRefKey({ id: DIAGRAM_ID })
  return {
    snapshots: {
      [key]: {
        key,
        id: DIAGRAM_ID,
        status: 'ready',
        title: 'Order flow',
        version: 1,
        page: placed.pages[0]!,
        pages: [{ id: 'main', name: 'Main' }],
      },
    },
    svgs: [
      {
        key,
        id: DIAGRAM_ID,
        title: 'Order flow',
        pageName: 'Main',
        svg: `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><text>${label}</text></svg>`,
        width: 320,
        height: 180,
      },
    ],
    digest,
  }
}

/**
 * Waits for real asynchronous work (disk reads/writes, diagram checks, publish calls) until `met`
 * holds, without advancing the fake clock.
 */
async function until(met: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + WAIT_TIMEOUT_MS
  let turns = 0
  while (!met()) {
    if (performance.now() >= deadline) {
      throw new Error(`Timed out waiting for ${what}`)
    }
    if (turns < 20) {
      turns++
      await new Promise((resolve) => setImmediate(resolve))
    } else {
      await new Promise((resolve) => realSetTimeout(resolve, 10))
    }
  }
}

async function setupSharing(options?: {
  initialDigest?: string
  legacyPublished?: boolean
  storedDigest?: unknown
  autoEnabled?: boolean
}) {
  const contentDir = join(dir, 'content')
  const viewerDir = join(dir, 'viewer')
  await mkdir(contentDir, { recursive: true })
  await mkdir(viewerDir, { recursive: true })
  const docFile = join(contentDir, CONTENT_ENTRIES.document)
  const viewerFile = join(viewerDir, 'document.js')
  await writeFile(docFile, `# Spec\n\n![Order flow](kettu://artifact/${DIAGRAM_ID})\n`)
  await writeFile(viewerFile, 'console.log("viewer")\n')

  if (options?.legacyPublished || options?.autoEnabled) {
    await writeFile(
      join(dir, 'published-artifacts.json'),
      JSON.stringify({
        version: 3,
        account: null,
        published: options.legacyPublished
          ? [
              {
                id: DOC_ID,
                target: 'kettu',
                ref: PAGE,
                url: PAGE_URL,
                version: 1,
                publishedAt: START,
                accountId: ACCOUNT.id,
                accountEmail: ACCOUNT.email,
                access: 'private',
                code: null,
                ...('storedDigest' in options ? { diagramsDigest: options.storedDigest } : {}),
              },
            ]
          : [],
        auto: options.autoEnabled
          ? {
              enabled: true,
              confirmed: true,
              chosen: true,
              since: START,
              accountId: ACCOUNT.id,
              declined: [],
            }
          : null,
      }),
    )
  }

  let liveDigest = options?.initialDigest ?? 'digest-v1'
  let liveLabel = 'Step 1'
  let artifactChecks = 0
  const calls: { method: string; url: string }[] = []
  const pendingTimers = new Map<ReturnType<typeof setTimeout>, number>()
  const brief: ArtifactBrief = {
    id: DOC_ID,
    version: 1,
    createdAt: START - 5_000,
    updatedAt: START - 5_000,
    deleted: false,
  }

  const sharing = await Sharing.load({
    userDataPath: dir,
    contentDir,
    host: {
      content: async (_id, version) => ({
        kind: 'found',
        version: version ?? 1,
        title: 'Spec',
        key: 'k',
        strict: false,
        type: { name: 'document', format: 1 },
        files: [{ path: CONTENT_ENTRIES.document, file: docFile, size: 64 }],
      }),
      artifacts: async () => {
        artifactChecks++
        return [brief]
      },
      embeddedDiagrams: async () => ({
        kind: 'resolved',
        resolved: resolvedDiagram(liveDigest, liveLabel),
      }),
    },
    kettu: {
      base: 'https://account.example',
      account: () => ACCOUNT,
      withToken: (call) => call('token'),
    },
    cipher: { encrypt: async (text) => text, decrypt: async (text) => text },
    encryptionAvailable: async () => true,
    plainText: () => false,
    viewerFiles: async () => [{ path: 'document.js', file: viewerFile }],
    rasterizeDiagram: async () => PNG_BYTES,
    fetch: async (url, init) => {
      const method = init.method ?? 'GET'
      calls.push({ method, url })
      if (method === 'POST' && url.includes('/api/v1/shares')) {
        return new Response(
          JSON.stringify({ id: PAGE, url: PAGE_URL, access: 'private', code: null }),
          { status: 201 },
        )
      }
      if (method === 'PUT' && url.includes(`/api/v1/shares/${PAGE}`)) {
        return new Response(null, { status: 204 })
      }
      if (method === 'GET' && url.endsWith('/api/v1/shares')) {
        return new Response(
          JSON.stringify({
            pages: [{ id: PAGE, url: PAGE_URL, bytes: 1, access: 'private', code: null }],
            usage: { bytes: 1, limit: 100 },
          }),
          { status: 200 },
        )
      }
      return new Response(null, { status: 500 })
    },
    now: () => clock,
    timers: {
      set(callback, ms) {
        const timer = setTimeout(() => {
          pendingTimers.delete(timer)
          callback()
        }, ms)
        pendingTimers.set(timer, ms)
        return timer
      },
      clear(timer) {
        pendingTimers.delete(timer)
        clearTimeout(timer)
      },
    },
  })
  started.push(sharing)

  return {
    sharing,
    calls,
    pendingTimers,
    artifactChecks: () => artifactChecks,
    setDiagram: (digest: string, label: string) => {
      liveDigest = digest
      liveLabel = label
    },
  }
}

beforeEach(async () => {
  vi.useRealTimers()
  realSetTimeout = globalThis.setTimeout
  dir = await mkdtemp(join(tmpdir(), 'kettu-sharing-diagrams-'))
  clock = START
  started = []
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(async () => {
  vi.useRealTimers()
  for (const sharing of started) await sharing.flush()
  await rm(dir, { recursive: true, force: true })
})

describe('Published page embedded diagram staleness', () => {
  it('stores the diagram digest at publish, flags diagramsChanged after diagram edits, and clears it on update', async () => {
    const { sharing, calls, setDiagram } = await setupSharing({ initialDigest: 'digest-v1' })

    const published = await sharing.publish(DOC_ID, 1, 'kettu', 'private')
    expect('status' in published).toBe(true)
    expect(sharing.status().published[0]?.diagramsChanged).toBeUndefined()

    await sharing.flush()
    const savedBefore = JSON.parse(
      await readFile(join(dir, 'published-artifacts.json'), 'utf8'),
    ) as { published: { diagramsDigest?: string }[] }
    expect(savedBefore.published[0]?.diagramsDigest).toBe('digest-v1')

    // Edit the referenced diagram while the document remains at version 1.
    setDiagram('digest-v2', 'Step 2')
    clock += 2_000
    await sharing.refresh()
    expect(sharing.status().published[0]?.diagramsChanged).toBe(true)

    // Manual update pushes the refreshed diagram PNG and clears diagramsChanged.
    const updated = await sharing.update(DOC_ID, 1)
    expect('status' in updated).toBe(true)
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1)
    expect(sharing.status().published[0]?.diagramsChanged).toBeUndefined()

    await sharing.flush()
    const savedAfter = JSON.parse(
      await readFile(join(dir, 'published-artifacts.json'), 'utf8'),
    ) as { published: { diagramsDigest?: string }[] }
    expect(savedAfter.published[0]?.diagramsDigest).toBe('digest-v2')
  })

  it('auto-updates a Kettu page after diagram edits settle when automatic publishing is enabled', async () => {
    const { sharing, calls, pendingTimers, setDiagram } = await setupSharing({
      initialDigest: 'digest-v1',
      autoEnabled: true,
    })

    const published = await sharing.publish(DOC_ID, 1, 'kettu', 'private')
    expect('status' in published).toBe(true)
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0)

    // Edit the diagram: auto-publish should detect it and wait out the quiet window first.
    setDiagram('digest-v2', 'Updated step')
    clock += 1_000
    sharing.artifactsChanged()
    vi.advanceTimersByTime(1_100)
    // Wait until the quiet-window round finishes and schedules its retry timer (or unexpectedly
    // sends a PUT), without advancing the fake clock past AUTO_QUIET_MS.
    await until(
      () => pendingTimers.size > 0 || calls.some((c) => c.method === 'PUT'),
      'auto-publish quiet-window check to finish',
    )
    expect(sharing.status().published[0]?.diagramsChanged).toBe(true)
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0)
    expect([...pendingTimers.values()]).toEqual([AUTO_QUIET_MS])

    // Once quiet for AUTO_QUIET_MS, auto-publish updates the page automatically.
    clock += AUTO_QUIET_MS + 500
    vi.advanceTimersByTime(AUTO_QUIET_MS + 1_000)
    await until(() => calls.some((c) => c.method === 'PUT'), 'auto-publish PUT after quiet window')
    await until(
      () => sharing.status().published[0]?.diagramsChanged === undefined,
      'diagramsChanged to clear after auto-update',
    )
    await sharing.flush()
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1)
    expect(sharing.status().published[0]?.diagramsChanged).toBeUndefined()
  })

  it('treats legacy published pages without a stored diagramsDigest as unchanged', async () => {
    const { sharing, calls, artifactChecks, pendingTimers } = await setupSharing({
      initialDigest: 'digest-live',
      legacyPublished: true,
      autoEnabled: true,
    })

    await sharing.refresh()
    expect(sharing.status().published[0]?.diagramsChanged).toBeUndefined()

    clock += AUTO_QUIET_MS + 10_000
    const before = artifactChecks()
    sharing.artifactsChanged()
    vi.advanceTimersByTime(AUTO_QUIET_MS + 10_000)
    await until(() => artifactChecks() > before, 'first auto-publish check to start')
    // runAuto() serializes rounds, so a second round only reads artifacts after the first round
    // has finished every async step it triggered.
    sharing.artifactsChanged()
    vi.advanceTimersByTime(1_100)
    await until(() => artifactChecks() > before + 1, 'auto-publish check to finish')
    expect(pendingTimers.size).toBe(0)
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0)
    expect(sharing.status().published[0]?.diagramsChanged).toBeUndefined()
  })

  it('keeps a stored page whose digest cannot be read', async () => {
    const { sharing } = await setupSharing({ legacyPublished: true, storedDigest: 'not a digest' })

    expect(sharing.status().published).toHaveLength(1)
    expect(sharing.status().published[0]?.diagramsChanged).toBeUndefined()
  })
})
