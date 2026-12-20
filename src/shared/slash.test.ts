import { describe, expect, it } from 'vitest'
import type { KettuCommand } from './agent-host'
import {
  parseCommandInvocation,
  qualifiedCommandName,
  type CommandOrigin,
  type SlashCommand,
} from './thread'
import {
  applySlashChoice,
  botDraftSlashCommands,
  keepsCompletedSlash,
  mergeCommands,
  nextSlashPopoverState,
  slashAt,
  slashKeys,
  slashPopoverAt,
  SlashPopoverTracker,
  type SlashPopoverTrackerState,
} from './slash'

const COMPACT: SlashCommand = { name: 'compact', description: 'Compact context' }
const CS_SKILL: SlashCommand = {
  name: 'cs',
  description: 'Run code stability skill',
  kind: 'skill',
}
const CS_PLAN_SKILL: SlashCommand = {
  name: 'cs-plan',
  description: 'Plan code stability task',
  kind: 'skill',
}
const REVIEW_SKILL: SlashCommand = {
  name: 'code-review',
  description: 'Review changes',
  kind: 'skill',
}

const COMMANDS: readonly SlashCommand[] = [COMPACT, CS_SKILL, CS_PLAN_SKILL, REVIEW_SKILL]

describe('slashPopoverAt and active-typing slash completion (#6165)', () => {
  it('keeps the popover open while typing an exact skill or leading command before existing whitespace', () => {
    const existing = ' review codestable/issues/320.md'
    const tracker = new SlashPopoverTracker('draft-1', existing, 0)

    // Typing `/`, `c`, `s` at index 0 right before existing leading whitespace.
    expect(tracker.sync('draft-1', `/${existing}`, 1, COMMANDS, null)).toEqual({
      start: 0,
      query: '',
    })
    expect(tracker.sync('draft-1', `/c${existing}`, 2, COMMANDS, null)).toEqual({
      start: 0,
      query: 'c',
    })
    expect(tracker.sync('draft-1', `/cs${existing}`, 3, COMMANDS, null)).toEqual({
      start: 0,
      query: 'cs',
    })
    // Idempotent repeated reads (e.g. React re-renders or command refreshes) stay open.
    expect(tracker.sync('draft-1', `/cs${existing}`, 3, COMMANDS, null)).toEqual({
      start: 0,
      query: 'cs',
    })

    // Same for a leading exclusive command typed right before existing whitespace.
    const cmdTracker = new SlashPopoverTracker('draft-cmd', existing, 0)
    expect(cmdTracker.sync('draft-cmd', `/compac${existing}`, 7, COMMANDS, null)).toEqual({
      start: 0,
      query: 'compac',
    })
    expect(cmdTracker.sync('draft-cmd', `/compact${existing}`, 8, COMMANDS, null)).toEqual({
      start: 0,
      query: 'compact',
    })

    // Mid-sentence skill typed right before existing whitespace also stays open while typing.
    const midTracker = new SlashPopoverTracker('draft-mid', 'please  review', 7)
    expect(midTracker.sync('draft-mid', 'please /c review', 9, COMMANDS, null)).toEqual({
      start: 7,
      query: 'c',
    })
    expect(midTracker.sync('draft-mid', 'please /cs review', 10, COMMANDS, null)).toEqual({
      start: 7,
      query: 'cs',
    })
    // Moving past and back onto the mid-sentence skill stays closed.
    expect(midTracker.sync('draft-mid', 'please /cs review', 11, COMMANDS, null)).toBeNull()
    expect(midTracker.sync('draft-mid', 'please /cs review', 10, COMMANDS, null)).toBeNull()
  })

  it('opens when /cs is inserted in one step (paste or IME commit) before existing whitespace', () => {
    const prev: SlashPopoverTrackerState = {
      text: ' review doc.md',
      caret: 0,
      activeStart: null,
    }
    const next = nextSlashPopoverState(prev, '/cs review doc.md', 3, COMMANDS, null)
    expect(next.slash).toEqual({ start: 0, query: 'cs' })
    expect(next.state.activeStart).toBe(0)
  })

  it('keeps the popover open when backspacing from a longer prefix onto an exact skill before whitespace', () => {
    const tracker = new SlashPopoverTracker('draft-1', '/cs-plan review doc.md', 8)
    // Editing from /cs-plan -> /cs- -> /cs keeps the popover active.
    expect(tracker.sync('draft-1', '/cs- review doc.md', 4, COMMANDS, null)).toEqual({
      start: 0,
      query: 'cs-',
    })
    expect(tracker.sync('draft-1', '/cs review doc.md', 3, COMMANDS, null)).toEqual({
      start: 0,
      query: 'cs',
    })
  })

  it('closes once the user moves past the trailing space and does not reopen when moving back', () => {
    const existing = ' review doc.md'
    const tracker = new SlashPopoverTracker('draft-1', existing, 0)

    expect(tracker.sync('draft-1', `/c${existing}`, 2, COMMANDS, null)).toEqual({
      start: 0,
      query: 'c',
    })
    expect(tracker.sync('draft-1', `/cs${existing}`, 3, COMMANDS, null)).toEqual({
      start: 0,
      query: 'cs',
    })

    // Moving past the existing space (or typing a space) closes the popover.
    expect(tracker.sync('draft-1', `/cs${existing}`, 4, COMMANDS, null)).toBeNull()

    // Moving the cursor back onto the trailing edge of `/cs| ` must not reopen it.
    expect(tracker.sync('draft-1', `/cs${existing}`, 3, COMMANDS, null)).toBeNull()
  })

  it('does not reopen when moving the cursor onto an already-committed command or skill edge', () => {
    // Direct static checks preserve historical behavior when not actively typing.
    expect(slashPopoverAt('/code-review ', 12, COMMANDS, null)).toBeNull()
    expect(slashPopoverAt('/compact ', 8, COMMANDS, null)).toBeNull()
    expect(slashPopoverAt('/cs review doc.md', 3, COMMANDS, null)).toBeNull()
    expect(slashPopoverAt('/cs review doc.md', 3, COMMANDS, null, true)).toEqual({
      start: 0,
      query: 'cs',
    })

    // Caret-only move from the end of existing text onto `/code-review| fix`.
    const tracker = new SlashPopoverTracker('draft-1', '/code-review fix this', 21)
    expect(tracker.sync('draft-1', '/code-review fix this', 12, COMMANDS, null)).toBeNull()

    // Deleting an extra trailing space after an already-committed token does not reopen either.
    const spaceTracker = new SlashPopoverTracker('draft-2', '/cs  review', 4)
    expect(spaceTracker.sync('draft-2', '/cs review', 3, COMMANDS, null)).toBeNull()

    // Switching drafts onto an existing committed `/cs review` at caret 3 stays closed.
    expect(tracker.sync('draft-other', '/cs review', 3, COMMANDS, null)).toBeNull()
  })

  it('still suppresses a chosen slash token and still opens when editing in the middle or at end of text', () => {
    const completed = { start: 0, name: REVIEW_SKILL.name }
    expect(slashPopoverAt('/code-review ', 13, COMMANDS, completed)).toBeNull()
    expect(slashPopoverAt('/code-review ', 12, COMMANDS, completed, true)).toBeNull()
    expect(slashPopoverAt('/code-review', 12, COMMANDS, completed, true)).toBeNull()
    expect(keepsCompletedSlash('/code-review ', completed, slashAt('/code-review ', 13))).toBe(true)
    expect(keepsCompletedSlash('/code-review', completed, slashAt('/code-review', 12))).toBe(true)

    // Typing a second slash clears completed suppression for the first token.
    const secondText = '/code-review /cs'
    expect(keepsCompletedSlash(secondText, completed, slashAt(secondText, secondText.length))).toBe(
      false,
    )
    expect(slashPopoverAt(secondText, secondText.length, COMMANDS, completed)).toEqual({
      start: 13,
      query: 'cs',
    })

    // Caret at end of text (no trailing space) or in the middle of a slash word opens cleanly.
    expect(slashPopoverAt('/code-review', 12, COMMANDS, null)).toEqual({
      start: 0,
      query: 'code-review',
    })
    expect(slashPopoverAt('/code-review ', 5, COMMANDS, null)).toEqual({
      start: 0,
      query: 'code-review',
    })

    // Resetting after picking from the popover closes immediately even if caret lands at edge.
    const tracker = new SlashPopoverTracker('draft-1', ' review', 0)
    expect(tracker.sync('draft-1', '/cs review', 3, COMMANDS, null)).toEqual({
      start: 0,
      query: 'cs',
    })
    tracker.reset('draft-1', '/cs review', 4)
    expect(tracker.sync('draft-1', '/cs review', 3, COMMANDS, { start: 0, name: 'cs' })).toBeNull()
    expect(tracker.sync('draft-1', '/cs review', 3, COMMANDS, null)).toBeNull()
  })
})

describe('mergeCommands and command invocation disambiguation (#7487)', () => {
  const alphaOrigin: CommandOrigin = {
    kind: 'plugin',
    id: 'p111111111111',
    name: 'kit',
    title: 'Alpha',
  }
  const betaOrigin: CommandOrigin = {
    kind: 'plugin',
    id: 'p222222222222',
    name: 'kit',
    title: 'Beta',
  }
  const otherOrigin: CommandOrigin = {
    kind: 'plugin',
    id: 'p333333333333',
    name: 'other',
    title: 'Other',
  }

  it('parses bare, qualified, disambiguated, and malformed slash invocations safely', () => {
    expect(parseCommandInvocation('review')).toEqual({
      qualifier: null,
      name: 'review',
      pluginId: null,
    })
    expect(parseCommandInvocation('kit:review')).toEqual({
      qualifier: 'kit',
      name: 'review',
      pluginId: null,
    })
    expect(parseCommandInvocation('kit:review#p222222222222')).toEqual({
      qualifier: 'kit',
      name: 'review',
      pluginId: 'p222222222222',
    })
    expect(parseCommandInvocation('kit:review#')).toEqual({
      qualifier: 'kit',
      name: 'review#',
      pluginId: null,
    })
    expect(parseCommandInvocation('kit:#p222222222222')).toEqual({
      qualifier: 'kit',
      name: '#p222222222222',
      pluginId: null,
    })
    expect(parseCommandInvocation(':review')).toEqual({
      qualifier: null,
      name: ':review',
      pluginId: null,
    })
    expect(qualifiedCommandName('review', alphaOrigin, false)).toBe('kit:review')
    expect(qualifiedCommandName('review', alphaOrigin, true)).toBe('kit:review#p111111111111')
    expect(qualifiedCommandName('review', { kind: 'user' }, true)).toBe('user:review')
  })

  it('only appends #pluginId when multiple commands share qualifier:name or collide with agent/builtin', () => {
    const kettu: KettuCommand[] = [
      { name: 'review', description: 'Alpha', origin: alphaOrigin },
      { name: 'review', description: 'Beta', origin: betaOrigin },
      { name: 'review', description: 'Other', origin: otherOrigin },
      { name: 'deploy', description: 'Unique deploy', origin: alphaOrigin },
    ]
    const merged = mergeCommands({ builtin: [], kettu, agent: [] })
    expect(merged.map((c) => c.name)).toEqual([
      'kit:review#p111111111111',
      'kit:review#p222222222222',
      'other:review',
      'deploy',
    ])
    expect(new Set(slashKeys(merged).values()).size).toBe(merged.length)

    // When an agent already owns both `review` and `kit:review`, a single plugin `kit` still
    // disambiguates so it is not shadowed by the agent's `kit:review`.
    const agentShadowed = mergeCommands({
      builtin: [],
      kettu: [{ name: 'review', description: 'Alpha', origin: alphaOrigin }],
      agent: [
        { name: 'review', description: 'Agent review' },
        { name: 'kit:review', description: 'Agent namespaced review' },
      ],
    })
    expect(agentShadowed.map((c) => c.name)).toEqual([
      'kit:review#p111111111111',
      'review',
      'kit:review',
    ])
  })

  it('replaces a previously chosen disambiguated command cleanly when switching plugins via applySlashChoice', () => {
    const kettu: KettuCommand[] = [
      { name: 'review', description: 'Alpha', origin: alphaOrigin },
      { name: 'review', description: 'Beta', origin: betaOrigin },
    ]
    const merged = mergeCommands({ builtin: [], kettu, agent: [] })
    const [alpha, beta] = merged
    const pickedAlpha = applySlashChoice('/rev', { start: 0, query: 'rev' }, alpha!, merged)
    expect(pickedAlpha.text).toBe('/kit:review#p111111111111 ')

    const withMidSlash = `${pickedAlpha.text}check /rev`
    const switchedToBeta = applySlashChoice(
      withMidSlash,
      { start: withMidSlash.indexOf('/rev'), query: 'rev' },
      beta!,
      merged,
    )
    expect(switchedToBeta.text).toBe('/kit:review#p222222222222 check ')
  })

  it('merges agent skills and Kettu commands for blank Bot draft chats while omitting /btw (#7486)', () => {
    const merged = botDraftSlashCommands({
      kettu: [
        { name: 'btw', description: 'User btw', origin: { kind: 'user' } },
        { name: 'deploy', description: 'Deploy flow', origin: alphaOrigin },
      ],
      agent: [
        { name: 'btw', description: 'Side question' },
        { name: 'compact', description: 'Compact context' },
        { name: 'my-skill', description: 'Agent skill', kind: 'skill' },
        {
          name: 'kettu-skill',
          description: 'Kettu tool skill',
          kind: 'skill',
          source: { kind: 'kettu' },
        },
      ],
    })
    expect(merged.map((c) => c.name)).toEqual(['deploy', 'compact', 'my-skill', 'kettu-skill'])
    expect(merged.filter((c) => c.kind === 'skill').map((c) => c.name)).toEqual([
      'my-skill',
      'kettu-skill',
    ])

    // Even when a host has no Kettu user/plugin commands, blank Bot chats still expose skills.
    const skillsOnly = botDraftSlashCommands({
      kettu: [],
      agent: [
        { name: '$codex-skill', description: 'Codex skill', kind: 'skill' },
        { name: 'btw', description: 'Side question' },
      ],
    })
    expect(skillsOnly).toEqual([
      { name: '$codex-skill', description: 'Codex skill', kind: 'skill' },
    ])
  })
})
