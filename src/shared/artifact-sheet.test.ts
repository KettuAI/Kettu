import { describe, expect, it } from 'vitest'
import { parseWorkbook, resolveCells, type CellStyle, type WorkbookSheet } from './artifact-sheet'

const fill: CellStyle = { fill: '#fff3bf' }
const bold: CellStyle = { bold: true }
const f = (range: string, style: CellStyle = fill) => ({ range, style })
const parse = (...sheets: WorkbookSheet[]) => parseWorkbook(JSON.stringify({ sheets }))

describe('sheet format range cell limits (#13953)', () => {
  it('caps cells covered by format ranges in validation and resolveCells', () => {
    const full = parse({ name: 'S', cells: {}, formats: [f('A1:IV10000')] })
    expect('problems' in full && full.problems[0]).toMatch(/format ranges/i)
    const many = Array.from({ length: 500 }, () => f('A1:J1000'))
    expect(parse({ name: 'S', cells: {}, formats: many })).toHaveProperty('problems')
    const s = { name: 'S1', cells: {}, formats: [f('A1:T5000')] }
    expect(parse(s, { ...s, name: 'S2', formats: [f('A1:T5001')] })).toHaveProperty('problems')
    expect(parse({ ...s, cells: { A1: 1 }, formats: [f('A1:T10000')] })).toHaveProperty('problems')
    expect(parse({ ...s, formats: [f('A1:T10000')] })).toHaveProperty('book')
    const ok = { ...s, cells: { A1: 'H' }, formats: [f('A1:D10'), f('A1:D1', bold)] }
    expect(parse(ok)).toHaveProperty('book')
    expect(resolveCells({ sheets: [ok] }, ok)[0]?.style).toEqual({ ...fill, ...bold })
    const huge = { ...s, formats: [f('A1:U10000'), f('A1', bold)] }
    expect(resolveCells({ sheets: [huge] }, huge)).toHaveLength(1)
  })
})
