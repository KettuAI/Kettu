import { describe, expect, it } from 'vitest'
import {
  resolveToolCallCardHeadState,
  type ToolCallCardStatus,
  type ToolCallChevronPlacement,
} from './tool-call-card'

const ALL_STATUSES: readonly ToolCallCardStatus[] = ['running', 'success', 'error', 'cancelled']
const FINISHED_STATUSES: readonly ToolCallCardStatus[] = ['success', 'error', 'cancelled']
const ALL_PLACEMENTS: readonly ToolCallChevronPlacement[] = ['before', 'after']

describe('resolveToolCallCardHeadState', () => {
  it('hides the disclosure chevron while keeping bodyless clickable cards interactive', () => {
    for (const chevron of ALL_PLACEMENTS) {
      for (const status of ALL_STATUSES) {
        expect(
          resolveToolCallCardHeadState({
            bodyless: true,
            hasActivate: true,
            status,
            chevron,
          }),
        ).toEqual({
          inert: false,
          showChevron: false,
          expandable: false,
        })
      }
    }
  })

  it('keeps normal expandable cards with bodies rendering their chevron and toggling inline', () => {
    for (const chevron of ALL_PLACEMENTS) {
      for (const status of ALL_STATUSES) {
        expect(
          resolveToolCallCardHeadState({
            bodyless: false,
            hasActivate: false,
            status,
            chevron,
          }),
        ).toEqual({
          inert: false,
          showChevron: true,
          expandable: true,
        })
      }
    }
  })

  it('omits the leading chevron on finished inert bodyless cards so undoing a memory step never pops one in', () => {
    for (const status of FINISHED_STATUSES) {
      expect(
        resolveToolCallCardHeadState({
          bodyless: true,
          hasActivate: false,
          status,
          chevron: 'before',
        }),
      ).toEqual({
        inert: true,
        showChevron: false,
        expandable: false,
      })
    }
  })

  it('keeps the leading chevron for a running lone step before details arrive and the hidden trailing slot on rail rows', () => {
    expect(
      resolveToolCallCardHeadState({
        bodyless: true,
        hasActivate: false,
        status: 'running',
        chevron: 'before',
      }),
    ).toEqual({
      inert: true,
      showChevron: true,
      expandable: false,
    })

    for (const status of ALL_STATUSES) {
      expect(
        resolveToolCallCardHeadState({
          bodyless: true,
          hasActivate: false,
          status,
          chevron: 'after',
        }),
      ).toEqual({
        inert: true,
        showChevron: true,
        expandable: false,
      })
    }
  })

  it('keeps standalone MemoryStep chevron-free across written and undone transitions', () => {
    const written = resolveToolCallCardHeadState({
      bodyless: true,
      hasActivate: true,
      status: 'success',
      chevron: 'before',
    })
    const undone = resolveToolCallCardHeadState({
      bodyless: true,
      hasActivate: false,
      status: 'cancelled',
      chevron: 'before',
    })
    expect(written).toEqual({ inert: false, showChevron: false, expandable: false })
    expect(undone).toEqual({ inert: true, showChevron: false, expandable: false })
  })
})
