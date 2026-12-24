import { describe, expect, it } from 'vitest'
import {
  DISABLED_GIT_MENU_STATE,
  MAX_GIT_MENU_COUNT,
  parseGitMenuState,
  sameGitMenuLabels,
  sameGitMenuState,
  type GitMenuState,
} from './git-menu'

const ACTIVE_REPO: GitMenuState = {
  commit: true,
  commitAndPush: true,
  fetch: true,
  pull: false,
  pullCount: 0,
  push: true,
  pushKind: 'push',
  pushCount: 2,
  switchBranch: true,
  newBranch: true,
  nextChange: true,
  previousChange: false,
  init: false,
}

describe('parseGitMenuState', () => {
  it('accepts well-formed Git menu states across repo and non-repo shapes', () => {
    expect(parseGitMenuState(DISABLED_GIT_MENU_STATE)).toEqual(DISABLED_GIT_MENU_STATE)
    expect(parseGitMenuState(ACTIVE_REPO)).toEqual(ACTIVE_REPO)
    expect(
      parseGitMenuState({
        ...DISABLED_GIT_MENU_STATE,
        push: true,
        pushKind: 'publishBranch',
      }),
    ).toEqual({
      ...DISABLED_GIT_MENU_STATE,
      push: true,
      pushKind: 'publishBranch',
    })
    expect(
      parseGitMenuState({
        ...DISABLED_GIT_MENU_STATE,
        push: true,
        pushKind: 'publishRepo',
        pullCount: MAX_GIT_MENU_COUNT,
        pushCount: MAX_GIT_MENU_COUNT,
      }),
    ).toEqual({
      ...DISABLED_GIT_MENU_STATE,
      push: true,
      pushKind: 'publishRepo',
      pullCount: MAX_GIT_MENU_COUNT,
      pushCount: MAX_GIT_MENU_COUNT,
    })
    expect(parseGitMenuState({ ...DISABLED_GIT_MENU_STATE, init: true })).toEqual({
      ...DISABLED_GIT_MENU_STATE,
      init: true,
    })
  })

  it('rejects non-objects, missing fields, wrong types, invalid enums, and out-of-range counts', () => {
    for (const bad of [
      null,
      undefined,
      'commit',
      42,
      [],
      {},
      { ...ACTIVE_REPO, commit: 'yes' },
      { ...ACTIVE_REPO, init: 1 },
      { ...ACTIVE_REPO, pullCount: -1 },
      { ...ACTIVE_REPO, pullCount: 1.5 },
      { ...ACTIVE_REPO, pullCount: Number.NaN },
      { ...ACTIVE_REPO, pullCount: MAX_GIT_MENU_COUNT + 1 },
      { ...ACTIVE_REPO, pushCount: -1 },
      { ...ACTIVE_REPO, pushCount: MAX_GIT_MENU_COUNT + 1 },
      { ...ACTIVE_REPO, pushKind: 'forcePush' },
      { ...ACTIVE_REPO, pushKind: null },
    ]) {
      expect(parseGitMenuState(bad)).toBeNull()
    }

    const missingInit = { ...ACTIVE_REPO } as Record<string, unknown>
    delete missingInit.init
    expect(parseGitMenuState(missingInit)).toBeNull()
  })
})

describe('sameGitMenuState and sameGitMenuLabels', () => {
  it('distinguishes enable-only changes from label changes', () => {
    expect(sameGitMenuState(ACTIVE_REPO, { ...ACTIVE_REPO })).toBe(true)
    expect(sameGitMenuLabels(ACTIVE_REPO, { ...ACTIVE_REPO })).toBe(true)

    const enableChanged: GitMenuState = { ...ACTIVE_REPO, commit: false, nextChange: false }
    expect(sameGitMenuState(ACTIVE_REPO, enableChanged)).toBe(false)
    expect(sameGitMenuLabels(ACTIVE_REPO, enableChanged)).toBe(true)

    expect(sameGitMenuLabels(ACTIVE_REPO, { ...ACTIVE_REPO, pushCount: 3 })).toBe(false)
    expect(sameGitMenuLabels(ACTIVE_REPO, { ...ACTIVE_REPO, pullCount: 1 })).toBe(false)
    expect(sameGitMenuLabels(ACTIVE_REPO, { ...ACTIVE_REPO, pushKind: 'publishBranch' })).toBe(
      false,
    )
  })
})
