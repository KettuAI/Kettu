import { describe, expect, it } from 'vitest'
import enArtifacts from './locales/en/artifacts.json'
import zhArtifacts from './locales/zh-CN/artifacts.json'
import {
  SWITCHER_MAX_SHOWN,
  buildArtifactSwitcherEntries,
  shouldShowViewerBackButton,
} from './artifact-switcher'

describe('shouldShowViewerBackButton', () => {
  it('shows the Back to Artifacts button only in the main viewer, not in the side panel', () => {
    expect(shouldShowViewerBackButton('main')).toBe(true)
    expect(shouldShowViewerBackButton('panel')).toBe(false)
  })
})

describe('buildArtifactSwitcherEntries', () => {
  const item = (id: string) => ({ id, title: `Artifact ${id}` })

  it('appends the create action and All Artifacts entry after recent project artifacts', () => {
    const entries = buildArtifactSwitcherEntries({
      currentId: 'b',
      currentKind: 'document',
      latest: [item('a'), item('b'), item('c')],
      own: item('b'),
    })

    expect(entries).toEqual([
      { kind: 'artifact', artifact: item('a'), current: false },
      { kind: 'artifact', artifact: item('b'), current: true },
      { kind: 'artifact', artifact: item('c'), current: false },
      { kind: 'ask', artifactKind: 'document', divider: true },
      { kind: 'all', divider: true },
    ])
  })

  it('pins the current artifact first when it is older than the top shown items', () => {
    const latest = Array.from({ length: SWITCHER_MAX_SHOWN }, (_, i) => item(`recent-${i}`))
    const own = item('older-own')
    const entries = buildArtifactSwitcherEntries({
      currentId: own.id,
      currentKind: 'web',
      latest,
      own,
    })

    const artifactEntries = entries.filter((entry) => entry.kind === 'artifact')
    expect(artifactEntries).toHaveLength(SWITCHER_MAX_SHOWN)
    expect(artifactEntries[0]).toEqual({ kind: 'artifact', artifact: own, current: true })
    expect(artifactEntries[SWITCHER_MAX_SHOWN - 1]).toEqual({
      kind: 'artifact',
      artifact: item(`recent-${SWITCHER_MAX_SHOWN - 2}`),
      current: false,
    })
    expect(entries.at(-2)).toEqual({ kind: 'ask', artifactKind: 'web', divider: true })
    expect(entries.at(-1)).toEqual({ kind: 'all', divider: true })
  })

  it('omits the leading divider before the create action when no project artifacts are listed', () => {
    const entries = buildArtifactSwitcherEntries({
      currentId: 'solo',
      currentKind: 'canvas',
      latest: [],
    })

    expect(entries).toEqual([
      { kind: 'ask', artifactKind: 'canvas', divider: false },
      { kind: 'all', divider: true },
    ])
  })
})

describe('artifact viewer back and switcher locales', () => {
  it('defines Back to Artifacts and All Artifacts labels in both en and zh-CN locales', () => {
    expect(enArtifacts.page.backToArtifacts.trim().length).toBeGreaterThan(0)
    expect(zhArtifacts.page.backToArtifacts.trim().length).toBeGreaterThan(0)
    expect(enArtifacts.viewer.switcher.allArtifacts.trim().length).toBeGreaterThan(0)
    expect(zhArtifacts.viewer.switcher.allArtifacts.trim().length).toBeGreaterThan(0)
  })
})
