import { describe, expect, it } from 'vitest'
import {
  INDENT_PAD,
  isLastSwarmMember,
  NESTED_STEP,
  nestedChildTreeLeft,
  resolveTreeLevel,
  ROW_PAD,
  sidebarRowLayout,
  TREE_LINE_OFFSET,
  TREE_TICK_END,
  usesInlineChildToggle,
} from './sidebar-tree'

describe('sidebar-tree layout geometry', () => {
  it('keeps top-level rows free of tree connectors at their base padding', () => {
    expect(sidebarRowLayout({ indent: true })).toEqual({
      base: INDENT_PAD,
      level: 0,
      pad: 30,
      treeBase: null,
      treeLeft: null,
    })
    expect(sidebarRowLayout({ indent: false })).toEqual({
      base: ROW_PAD,
      level: 0,
      pad: 6,
      treeBase: null,
      treeLeft: null,
    })
  })

  it('places level-1 child rows at x=37 (indented) and x=13 (unindented)', () => {
    expect(sidebarRowLayout({ indent: true, branch: 'middle', depth: 1 })).toEqual({
      base: 30,
      level: 1,
      pad: 52,
      treeBase: 30,
      treeLeft: 37,
    })
    expect(sidebarRowLayout({ indent: true, branch: 'last' })).toEqual({
      base: 30,
      level: 1,
      pad: 52,
      treeBase: 30,
      treeLeft: 37,
    })
    expect(sidebarRowLayout({ indent: false, branch: 'middle', depth: 1 })).toEqual({
      base: 6,
      level: 1,
      pad: 28,
      treeBase: 6,
      treeLeft: 13,
    })
  })

  it('places nested level-2 rows (Started here children and grandchildren) at x=59 and scales deeper levels', () => {
    expect(sidebarRowLayout({ indent: true, branch: 'middle', depth: 2 })).toEqual({
      base: 30,
      level: 2,
      pad: 74,
      treeBase: 52,
      treeLeft: 59,
    })
    expect(sidebarRowLayout({ indent: true, branch: 'last', depth: 3 })).toEqual({
      base: 30,
      level: 3,
      pad: 96,
      treeBase: 74,
      treeLeft: 81,
    })
    expect(sidebarRowLayout({ indent: false, branch: 'last', depth: 2 })).toEqual({
      base: 6,
      level: 2,
      pad: 50,
      treeBase: 28,
      treeLeft: 35,
    })
  })

  it('normalizes depth to 0 when unbranched and at least 1 when branched', () => {
    expect(resolveTreeLevel(undefined, 2)).toBe(0)
    expect(resolveTreeLevel('middle', 0)).toBe(1)
    expect(resolveTreeLevel('last', 2)).toBe(2)
  })

  it('computes child Swarm tree lines directly under the parent row icon center', () => {
    expect(nestedChildTreeLeft(INDENT_PAD)).toBe(37)
    expect(nestedChildTreeLeft(INDENT_PAD + NESTED_STEP)).toBe(59)
    expect(nestedChildTreeLeft(ROW_PAD)).toBe(13)
    expect(nestedChildTreeLeft(ROW_PAD + NESTED_STEP)).toBe(35)
    expect(TREE_TICK_END - TREE_LINE_OFFSET).toBe(9)
  })
})

describe('usesInlineChildToggle', () => {
  it('uses the inline count toggle for branched rows with children so no left chevron overlaps the tree line', () => {
    expect(usesInlineChildToggle({ indent: true, branch: 'middle', hasChildren: true })).toBe(true)
    expect(usesInlineChildToggle({ indent: true, branch: 'last', hasChildren: true })).toBe(true)
    expect(usesInlineChildToggle({ indent: false, branch: 'middle', hasChildren: true })).toBe(true)
  })

  it('keeps the inline count toggle for unindented top-level rows and the left chevron for indented top-level rows', () => {
    expect(usesInlineChildToggle({ indent: false, branch: undefined, hasChildren: true })).toBe(
      true,
    )
    expect(usesInlineChildToggle({ indent: true, branch: undefined, hasChildren: true })).toBe(
      false,
    )
  })

  it('returns false whenever a row has no children', () => {
    expect(usesInlineChildToggle({ indent: true, branch: 'middle', hasChildren: false })).toBe(
      false,
    )
    expect(usesInlineChildToggle({ indent: false, branch: undefined, hasChildren: false })).toBe(
      false,
    )
  })
})

describe('isLastSwarmMember', () => {
  it('closes the connector on the final Swarm member only when no sibling child sessions follow', () => {
    expect(isLastSwarmMember(0, 3, false)).toBe(false)
    expect(isLastSwarmMember(1, 3, false)).toBe(false)
    expect(isLastSwarmMember(2, 3, false)).toBe(true)
    expect(isLastSwarmMember(2, 3, true)).toBe(false)
    expect(isLastSwarmMember(0, 1, false)).toBe(true)
    expect(isLastSwarmMember(0, 1, true)).toBe(false)
  })
})
