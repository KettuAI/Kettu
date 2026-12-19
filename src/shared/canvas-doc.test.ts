import { describe, expect, it } from 'vitest'
import enArtifacts from './locales/en/artifacts.json'
import zhArtifacts from './locales/zh-CN/artifacts.json'
import {
  applyCanvasOps,
  CANVAS_LIMITS,
  CanvasError,
  parseCanvasDoc,
  parseCanvasOps,
  stringifyCanvasDoc,
  type CanvasDoc,
  type CanvasOp,
} from './canvas-doc'

const PEN_POINTS = Array.from({ length: 9000 }, (_, j) => (j % 3 === 2 ? 0.5 : j))

function penOp(id: string): CanvasOp {
  return parseCanvasOps([
    {
      op: 'add',
      object: {
        type: 'note',
        kind: 'pen',
        canvas: 'canvas-1',
        id,
        points: PEN_POINTS,
        color: 'ink',
      },
    },
  ])[0]!
}

function docWithStrokes(count: number): CanvasDoc {
  return {
    format: 1,
    canvases: [{ id: 'canvas-1', name: 'Page 1' }],
    pages: [],
    notes: Array.from({ length: count }, (_, i) => ({
      id: `n${i}`,
      canvas: 'canvas-1',
      color: 'ink',
      locked: false,
      by: null,
      kind: 'pen',
      points: PEN_POINTS,
      width: 4,
      marker: false,
    })),
  }
}

describe('canvas document serialized size limits (#7470)', () => {
  it('enforces the same serialized char limit across parseCanvasDoc, stringifyCanvasDoc, and applyCanvasOps', () => {
    const valid = docWithStrokes(42)
    const serialized = stringifyCanvasDoc(valid)
    expect(serialized.length).toBeLessThanOrEqual(CANVAS_LIMITS.chars)
    expect(parseCanvasDoc(serialized).notes).toHaveLength(42)

    const oversized = docWithStrokes(43)
    const rawOversized = JSON.stringify(oversized, null, 2) + '\n'
    expect(rawOversized.length).toBeGreaterThan(CANVAS_LIMITS.chars)

    expect(() => parseCanvasDoc(rawOversized)).toThrowError(CanvasError)
    try {
      parseCanvasDoc(rawOversized)
    } catch (error) {
      expect(error).toBeInstanceOf(CanvasError)
      expect((error as CanvasError).code).toBe('too_large')
    }

    expect(() => stringifyCanvasDoc(oversized)).toThrowError(CanvasError)
    try {
      stringifyCanvasDoc(oversized)
    } catch (error) {
      expect(error).toBeInstanceOf(CanvasError)
      expect((error as CanvasError).code).toBe('too_large')
    }

    // Compact JSON under the char limit still fails `stringifyCanvasDoc` if pretty storage overflows.
    const compactOversized = JSON.stringify(oversized)
    expect(compactOversized.length).toBeLessThan(CANVAS_LIMITS.chars)
    const parsedCompact = parseCanvasDoc(compactOversized)
    expect(() => stringifyCanvasDoc(parsedCompact)).toThrowError(CanvasError)
  })

  it('rejects ops that push serialized size over the limit without mutating the document', () => {
    const base = docWithStrokes(42)
    const fortyThird = penOp('n42')

    expect(() => applyCanvasOps(base, [fortyThird])).toThrowError(CanvasError)
    try {
      applyCanvasOps(base, [fortyThird])
    } catch (error) {
      expect(error).toBeInstanceOf(CanvasError)
      expect((error as CanvasError).code).toBe('too_large')
    }
    expect(base.notes).toHaveLength(42)

    // A batch that swaps one stroke for another stays within the serialized limit and succeeds.
    const swapped = applyCanvasOps(base, [fortyThird, { op: 'remove', id: 'n0' }])
    expect(swapped.notes).toHaveLength(42)
    expect(swapped.notes.some((n) => n.id === 'n42')).toBe(true)
    expect(swapped.notes.some((n) => n.id === 'n0')).toBe(false)
    expect(stringifyCanvasDoc(swapped).length).toBeLessThanOrEqual(CANVAS_LIMITS.chars)
  })

  it('defines canvas.tooLarge copy in both en and zh-CN artifacts locales', () => {
    expect(enArtifacts.canvas.tooLarge.length).toBeGreaterThan(0)
    expect(zhArtifacts.canvas.tooLarge.length).toBeGreaterThan(0)
  })
})
