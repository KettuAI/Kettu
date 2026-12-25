import { describe, expect, it } from 'vitest'
import {
  asksFor,
  drawingCall,
  failureOf,
  isToolDrawing,
  jobIdsOf,
  MAX_DRAWN,
  namedPictures,
} from './drawing'
import type { ToolEntry } from './thread'

const call = (
  title: string,
  input: unknown = { prompt: 'a red fox' },
  toolKind: ToolEntry['toolKind'] = 'other',
) => drawingCall({ title, toolKind, rawInput: JSON.stringify(input) })

describe('which calls draw', () => {
  it('takes a tool by what its name says it does, whichever server it is of', () => {
    for (const title of [
      'magpie-image: generate_image',
      'mcp__minimax__text_to_image',
      'fal: createImage',
      'pics: edit_image',
      'comfy: txt2img',
    ]) {
      expect(call(title), title).toMatchObject({ certain: true, facts: { prompt: 'a red fox' } })
    }
    expect(drawingCall({ title: 'Generate image', toolKind: 'other' })).toEqual({
      certain: true,
      facts: {},
    })
  })

  it('takes none that shoots, looks for or reads pictures, nor a command of that name', () => {
    for (const title of [
      'browser: take_screenshot',
      'stock: search_images',
      'vision: describe_image',
      'docker: create_image_container',
      'video: generate_video',
      'kettu: generate_image',
    ]) {
      expect(call(title), title).toBeNull()
    }
    expect(call('generate_image', { prompt: 'x' }, 'execute')).toBeNull()
  })

  it('leaves another tool with a prompt for its result to tell, and one without alone', () => {
    expect(call('studio: run_model')).toMatchObject({ certain: false })
    expect(call('studio: run_model', { id: 'x' })).toBeNull()
  })

  it('reads the size, the count and the model of an input, within bounds', () => {
    const facts = (input: unknown) => call('pics: generate_image', input)?.facts
    expect(facts({ prompt: 'x', size: '1536x1024', n: 3, model: 'm-1' })).toEqual({
      prompt: 'x',
      ratio: 1.5,
      count: 3,
      model: 'm-1',
      server: 'pics',
    })
    expect(facts({ prompt: 'x', aspect_ratio: '16:9' })?.ratio).toBeCloseTo(16 / 9)
    expect(facts({ prompt: 'x', width: 9000, height: 1, n: 500 })).toMatchObject({
      ratio: 4,
      count: MAX_DRAWN,
    })
  })
})

describe('what a result says', () => {
  it('finds the ids to ask with, and the call that passes one on', () => {
    const text = 'still being made. Call generation_result with id img_7f3a91c2 in 20 seconds.'
    expect(jobIdsOf(text)).toEqual(['img_7f3a91c2'])
    expect(jobIdsOf('{"task_id": "0193-ab"}')).toEqual(['0193-ab'])
    expect(jobIdsOf('The id is unknown')).toEqual([])
    const ids = new Set(['img_7f3a91c2'])
    expect(asksFor('{"id":"img_7f3a91c2"}', ids)).toBe('img_7f3a91c2')
    expect(asksFor('{"id":"img_7f3a91c2-other"}', ids)).toBeNull()
  })

  it('finds files and addresses in prose, lists, links and JSON', () => {
    expect(namedPictures('saved to:\n- /Users/a/My Pictures/fox.png\n- out/b.webp').files).toEqual(
      expect.arrayContaining(['/Users/a/My Pictures/fox.png', 'out/b.webp']),
    )
    expect(namedPictures('```\nDone: `C:\\art\\fox.jpg`.\n```').files).toContain('C:\\art\\fox.jpg')
    const json = JSON.stringify({ data: [{ url: 'https://cdn.example/a?x=1' }], path: '/t/a.png' })
    expect(namedPictures(json)).toEqual({
      files: ['/t/a.png'],
      urls: ['https://cdn.example/a?x=1'],
    })
    expect(namedPictures('See https://e.example/docs and https://e.example/fox.png.')).toEqual({
      files: [],
      urls: ['https://e.example/fox.png', 'https://e.example/docs'],
    })
    expect(namedPictures('Wrote /etc/passwd and notes.txt')).toEqual({ files: [], urls: [] })
  })

  it('gives the reason of a failure in one line', () => {
    expect(failureOf('```\nError: Out of credits\nat x\n```')).toBe('Out of credits')
    expect(failureOf('{"error":{"message":"Blocked by policy"}}')).toBe('Blocked by policy')
    expect(failureOf('')).toBeUndefined()
    expect(failureOf('x'.repeat(5000))).toHaveLength(200)
  })

  it('refuses a stored drawing of another shape', () => {
    expect(isToolDrawing({ state: 'done', ms: 12, prompt: 'x' })).toBe(true)
    expect(isToolDrawing({ state: 'gone' })).toBe(false)
    expect(isToolDrawing({ state: 'done', ratio: 'wide' })).toBe(false)
    expect(isToolDrawing(null)).toBe(false)
  })
})
