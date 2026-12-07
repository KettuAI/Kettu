import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DecisionTools,
  REQUEST_DECISION_TOOL,
  type DecisionCreateRequest,
  type DecisionWaitOutcome,
} from './tools'

// Valid 1x1 PNG bytes (89 50 4E 47 ... IHDR 1x1 ... IEND).
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)

let projectDir: string

beforeEach(async () => {
  projectDir = await mkdtemp(path.join(tmpdir(), 'kettu-decision-tools-'))
  await writeFile(path.join(projectDir, 'a.png'), TINY_PNG)
  await writeFile(path.join(projectDir, 'b.png'), TINY_PNG)
  await writeFile(path.join(projectDir, 'not-img.txt'), 'plain text')
})

afterEach(async () => {
  await rm(projectDir, { recursive: true, force: true })
})

const caller = () => ({ sessionId: 'sess-1', project: projectDir, subagent: false })

function baseOptions(extra: Record<string, unknown>[] = []) {
  return [
    {
      id: 'opt-a',
      label: 'Compact bar',
      summary: 'Less chrome, more canvas',
      then: 'Apply the compact bar tokens',
      recommended: true,
      preview: { image: 'a.png' },
    },
    {
      id: 'opt-curr',
      label: 'Current bar',
      summary: 'Keep the existing layout',
      then: 'Leave the bar untouched',
      role: 'current',
      preview: { image: 'b.png' },
    },
    ...extra,
  ]
}

describe('DecisionTools (request_decision)', () => {
  it('validates counts, duplicates, recommended/current uniqueness, and preview shape', async () => {
    const tools = new DecisionTools({
      resolveArtifactFrame: async () => ({ version: 1, width: 800, height: 600 }),
      create: () => ({ entryId: 'd-1', version: 1, status: 'waiting' }),
      update: () => null,
      withdraw: () => null,
    })

    // Fewer than 2 options.
    const tooFew = await tools.call(caller(), REQUEST_DECISION_TOOL, {
      title: 'Pick one',
      context: 'Need to choose',
      options: [baseOptions()[0]],
    })
    expect(tooFew.isError).toBe(true)

    // More than 4 options.
    const tooMany = await tools.call(caller(), REQUEST_DECISION_TOOL, {
      title: 'Pick one',
      context: 'Need to choose',
      options: [1, 2, 3, 4, 5].map((n) => ({
        id: `o${n}`,
        label: `Option ${n}`,
        summary: 'Trade-off',
        then: 'Do it',
        preview: { html: `<div>${n}</div>` },
      })),
    })
    expect(tooMany.isError).toBe(true)

    // Duplicate option ids.
    const dupId = await tools.call(caller(), REQUEST_DECISION_TOOL, {
      title: 'Pick one',
      context: 'Need to choose',
      options: [
        { id: 'same', label: 'A', summary: 'S', then: 'T', preview: { html: '<div>A</div>' } },
        { id: 'same', label: 'B', summary: 'S', then: 'T', preview: { html: '<div>B</div>' } },
      ],
    })
    expect(dupId.isError).toBe(true)

    // More than one recommended.
    const twoRec = await tools.call(caller(), REQUEST_DECISION_TOOL, {
      title: 'Pick one',
      context: 'Need to choose',
      options: [
        {
          id: 'a',
          label: 'A',
          summary: 'S',
          then: 'T',
          recommended: true,
          preview: { html: '<div>A</div>' },
        },
        {
          id: 'b',
          label: 'B',
          summary: 'S',
          then: 'T',
          recommended: true,
          preview: { html: '<div>B</div>' },
        },
      ],
    })
    expect(twoRec.isError).toBe(true)

    // More than one current.
    const twoCurr = await tools.call(caller(), REQUEST_DECISION_TOOL, {
      title: 'Pick one',
      context: 'Need to choose',
      options: [
        {
          id: 'a',
          label: 'A',
          summary: 'S',
          then: 'T',
          role: 'current',
          preview: { html: '<div>A</div>' },
        },
        {
          id: 'b',
          label: 'B',
          summary: 'S',
          then: 'T',
          role: 'current',
          preview: { html: '<div>B</div>' },
        },
      ],
    })
    expect(twoCurr.isError).toBe(true)

    // Mixed preview keys.
    const mixedPreview = await tools.call(caller(), REQUEST_DECISION_TOOL, {
      title: 'Pick one',
      context: 'Need to choose',
      options: [
        {
          id: 'a',
          label: 'A',
          summary: 'S',
          then: 'T',
          preview: { image: 'a.png', html: '<div>nope</div>' },
        },
        { id: 'b', label: 'B', summary: 'S', then: 'T', preview: { html: '<div>B</div>' } },
      ],
    })
    expect(mixedPreview.isError).toBe(true)

    // Disallowed external script in HTML preview.
    const badHtml = await tools.call(caller(), REQUEST_DECISION_TOOL, {
      title: 'Pick one',
      context: 'Need to choose',
      options: [
        {
          id: 'a',
          label: 'A',
          summary: 'S',
          then: 'T',
          preview: { html: '<script src="https://evil.example/x.js"></script>' },
        },
        { id: 'b', label: 'B', summary: 'S', then: 'T', preview: { html: '<div>B</div>' } },
      ],
    })
    expect(badHtml.isError).toBe(true)

    // Non-image file or path traversal.
    const badImg = await tools.call(caller(), REQUEST_DECISION_TOOL, {
      title: 'Pick one',
      context: 'Need to choose',
      options: [
        { id: 'a', label: 'A', summary: 'S', then: 'T', preview: { image: 'not-img.txt' } },
        { id: 'b', label: 'B', summary: 'S', then: 'T', preview: { image: 'b.png' } },
      ],
    })
    expect(badImg.isError).toBe(true)

    const traversal = await tools.call(caller(), REQUEST_DECISION_TOOL, {
      title: 'Pick one',
      context: 'Need to choose',
      options: [
        { id: 'a', label: 'A', summary: 'S', then: 'T', preview: { image: '../outside.png' } },
        { id: 'b', label: 'B', summary: 'S', then: 'T', preview: { image: 'b.png' } },
      ],
    })
    expect(traversal.isError).toBe(true)

    // Unknown top-level parameter.
    const extraKey = await tools.call(caller(), REQUEST_DECISION_TOOL, {
      title: 'Pick one',
      context: 'Need to choose',
      options: baseOptions(),
      extra: true,
    })
    expect(extraKey.isError).toBe(true)
  })

  it('defaults to non-blocking waiting, orders current first, copies images to blobs, and picks swipe/side defaults', async () => {
    const captured: DecisionCreateRequest[] = []
    const renderPreviewPng = vi.fn(async () => ({
      bytes: new Uint8Array(TINY_PNG),
      width: 640,
      height: 400,
    }))
    const tools = new DecisionTools({
      resolveArtifactFrame: async () => ({ version: 3, width: 640, height: 400 }),
      renderPreviewPng,
      create: (_sessionId, req) => {
        captured.push(req)
        return { entryId: `d-${captured.length}`, version: 1, status: 'waiting' }
      },
      update: () => null,
      withdraw: () => null,
    })

    // Two image options -> defaults to swipe, current moved to index 0, image blobs copied.
    const twoRes = await tools.call(caller(), REQUEST_DECISION_TOOL, {
      title: 'Header height?',
      context: 'Pick before we update the rest of the shell.',
      options: baseOptions(),
    })
    expect(twoRes.isError).toBeFalsy()
    expect(twoRes.structuredContent).toMatchObject({
      ok: true,
      id: 'd-1',
      version: 1,
      status: 'waiting',
    })
    expect(captured[0]!.compare).toBe('swipe')
    expect(captured[0]!.blocking).toBe(false)
    expect(captured[0]!.options.map((o) => o.id)).toEqual(['opt-curr', 'opt-a'])
    expect(captured[0]!.blobs.length).toBeGreaterThanOrEqual(1)
    expect(captured[0]!.fallbackImages).toHaveLength(2)
    expect(captured[0]!.fallbackMarkdown).toContain('Header height?')
    expect(captured[0]!.fallbackMarkdown).toContain('Compact bar')

    // Three options mixing artifact frame + HTML + image -> defaults to side, renders PNGs for artifact & html.
    const threeRes = await tools.call(caller(), REQUEST_DECISION_TOOL, {
      title: 'Choose card layout',
      context: 'Three variants to compare.',
      options: [
        ...baseOptions(),
        {
          id: 'opt-art',
          label: 'Canvas frame',
          summary: 'Artifact preview',
          then: 'Implement frame C',
          preview: { artifact: 'art_123', frame: 'v1' },
        },
        {
          id: 'opt-html',
          label: 'HTML card',
          summary: 'Sandboxed HTML',
          then: 'Implement HTML layout',
          preview: { html: '<div style="padding:16px">Variant D</div>' },
        },
      ],
    })
    expect(threeRes.isError).toBeFalsy()
    expect(captured[1]!.compare).toBe('side')
    expect(renderPreviewPng).toHaveBeenCalledTimes(2)
    const artOpt = captured[1]!.options.find((o) => o.id === 'opt-art')!
    expect(artOpt.preview).toMatchObject({
      kind: 'artifact',
      artifactId: 'art_123',
      artifactVersion: 3,
      frame: 'v1',
    })
    expect(artOpt.preview.kind === 'artifact' && artOpt.preview.pngBlob).toBeTruthy()
    const htmlOpt = captured[1]!.options.find((o) => o.id === 'opt-html')!
    expect(htmlOpt.preview.kind).toBe('html')
    expect(htmlOpt.preview.kind === 'html' && htmlOpt.preview.htmlBlob).toBeTruthy()
    expect(htmlOpt.preview.kind === 'html' && htmlOpt.preview.pngBlob).toBeTruthy()
    expect(captured[1]!.fallbackImages).toHaveLength(4)
  })

  it('posts a revised version with id and withdraws with id + withdraw: true', async () => {
    const update = vi.fn(() => ({ entryId: 'd-1', version: 2, status: 'waiting' as const }))
    const withdraw = vi.fn(() => ({ entryId: 'd-1', status: 'withdrawn' as const }))
    const tools = new DecisionTools({
      resolveArtifactFrame: async () => ({ version: 1 }),
      create: () => null,
      update,
      withdraw,
      existingTitleAndContext: () => ({ title: 'Header height?', context: 'Original context' }),
    })

    const v2 = await tools.call(caller(), REQUEST_DECISION_TOOL, {
      id: 'd-1',
      options: baseOptions(),
    })
    expect(v2.isError).toBeFalsy()
    expect(update).toHaveBeenCalledOnce()
    expect(v2.structuredContent).toMatchObject({
      ok: true,
      id: 'd-1',
      version: 2,
      status: 'waiting',
    })

    const w = await tools.call(caller(), REQUEST_DECISION_TOOL, {
      id: 'd-1',
      withdraw: true,
    })
    expect(w.isError).toBeFalsy()
    expect(withdraw).toHaveBeenCalledWith('sess-1', 'd-1')
    expect(w.structuredContent).toMatchObject({
      ok: true,
      id: 'd-1',
      status: 'withdrawn',
    })
  })

  it('blocks when wait: true, returns picked result, and resumes waiting across callWaitMs', async () => {
    let settle!: (outcome: DecisionWaitOutcome) => void
    const answer = new Promise<DecisionWaitOutcome>((resolve) => {
      settle = resolve
    })
    const tools = new DecisionTools({
      resolveArtifactFrame: async () => ({ version: 1 }),
      create: () => ({ entryId: 'd-wait', version: 1, status: 'waiting', answer }),
      update: () => null,
      withdraw: () => null,
      callWaitMs: 15,
    })

    const first = await tools.call(caller(), REQUEST_DECISION_TOOL, {
      title: 'Pick color',
      context: 'Need your pick now.',
      options: baseOptions(),
      wait: true,
    })
    expect(first.isError).toBeFalsy()
    expect(first.structuredContent).toMatchObject({
      ok: true,
      id: 'd-wait',
      status: 'waiting',
      waiting: true,
    })

    const secondPromise = tools.call(caller(), REQUEST_DECISION_TOOL, { id: 'd-wait' })
    settle({
      kind: 'answered',
      answer: {
        kind: 'pick',
        optionId: 'opt-a',
        optionLabel: 'A · Compact bar',
        note: 'Keep the border subtle',
        answeredAt: 999,
      },
      optionThen: 'Apply the compact bar tokens',
    })
    const second = await secondPromise
    expect(second.isError).toBeFalsy()
    expect(second.structuredContent).toMatchObject({
      ok: true,
      id: 'd-wait',
      status: 'answered',
      answer: 'pick',
      optionId: 'opt-a',
      optionLabel: 'A · Compact bar',
      then: 'Apply the compact bar tokens',
      note: 'Keep the border subtle',
    })
  })
})
