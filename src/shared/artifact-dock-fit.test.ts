import { describe, expect, it } from 'vitest'
import { fitTools } from './artifact-dock-fit'

const tool = (id: string, stays = false) => ({ id, width: 30, stays })

describe('fitTools', () => {
  it('folds from the end, keeps what stays, and leaves room for the menu', () => {
    const tools = [tool('undo', true), tool('a'), tool('b'), tool('c', true), tool('d')]
    const at = { tools, rest: 40, more: 40 }
    expect(fitTools({ ...at, room: 210 })).toEqual([])
    expect(fitTools({ ...at, room: 200 })).toEqual(['b', 'd'])
    expect(fitTools({ ...at, room: 60 })).toEqual(['a', 'b', 'd'])
  })
})
